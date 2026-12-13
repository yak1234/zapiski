"""Lazy Unix-socket llama-server daemon manager for warm Metal embeddings & reranking."""

from __future__ import annotations

import fcntl
import http.client
import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

import numpy as np

from .config import ZapiskiConfig, resolve_gguf_path

DEFAULT_IDLE_SECONDS = 600


class DaemonError(RuntimeError):
    """Raised when llama-server or a model cannot be started or queried."""


_GGUF_SCALARS = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q", 12: "<d"}
_GGUF_STRING, _GGUF_ARRAY = 8, 9


def gguf_embedding_length(path: Path) -> int:
    """Read `<general.architecture>.embedding_length` from a GGUF file's metadata header.

    Raises ValueError when the file is not GGUF (v2/v3) or does not state the value.
    """
    with open(path, "rb") as f:
        file_size = os.fstat(f.fileno()).st_size

        def need(n: int) -> None:
            if n > file_size - f.tell():
                raise ValueError(f"{path}: GGUF header states {n} bytes past the end of the file")

        def read(fmt: str):
            size = struct.calcsize(fmt)
            data = f.read(size)
            if len(data) != size:
                raise ValueError(f"{path}: GGUF header ends early")
            return struct.unpack(fmt, data)[0]

        def read_str() -> str:
            n = read("<Q")
            need(n)
            data = f.read(n)
            if len(data) != n:
                raise ValueError(f"{path}: GGUF header ends early")
            return data.decode("utf-8", errors="replace")

        def read_value(vtype: int):
            if vtype in _GGUF_SCALARS:
                return read(_GGUF_SCALARS[vtype])
            if vtype == _GGUF_STRING:
                return read_str()
            if vtype == _GGUF_ARRAY:
                etype, count = read("<I"), read("<Q")
                if etype in _GGUF_SCALARS:  # skip fixed-size arrays without decoding them
                    nbytes = struct.calcsize(_GGUF_SCALARS[etype]) * count
                    need(nbytes)
                    f.seek(nbytes, os.SEEK_CUR)
                    return None
                if etype == _GGUF_STRING:
                    need(8 * count)  # each string has at least its 8-byte length
                for _ in range(count):
                    read_value(etype)
                return None
            raise ValueError(f"{path}: unknown GGUF value type {vtype}")

        if f.read(4) != b"GGUF":
            raise ValueError(f"{path}: not a GGUF file")
        version = read("<I")
        if version not in (2, 3):
            raise ValueError(f"{path}: unsupported GGUF version {version}")
        read("<Q")  # tensor count
        kv_count = read("<Q")
        meta: dict[str, object] = {}
        for _ in range(kv_count):
            key = read_str()
            meta[key] = read_value(read("<I"))
            arch = meta.get("general.architecture")
            if arch and f"{arch}.embedding_length" in meta:
                return int(meta[f"{arch}.embedding_length"])  # type: ignore[arg-type]
    raise ValueError(f"{path}: GGUF metadata has no <architecture>.embedding_length")


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, sock_path: str, timeout: float = 60.0) -> None:
        super().__init__("localhost", timeout=timeout)
        self.sock_path = sock_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self.sock_path)
        self.sock = sock


def _unix_request(
    sock_path: Path,
    method: str,
    path: str,
    payload: dict | None = None,
    timeout: float = 60.0,
) -> tuple[int, str]:
    conn = _UnixHTTPConnection(str(sock_path), timeout=timeout)
    try:
        headers = {"Content-Type": "application/json"} if payload is not None else {}
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        data = resp.read().decode("utf-8", errors="replace")
        return resp.status, data
    finally:
        conn.close()


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _health_ok(sock_path: Path, timeout: float = 1.5) -> bool:
    if not sock_path.exists():
        return False
    try:
        status, _ = _unix_request(sock_path, "GET", "/health", timeout=timeout)
        return status == 200
    except Exception:
        return False


@dataclass
class DaemonRoleStatus:
    role: str
    running: bool
    healthy: bool
    pid: int | None
    socket: str
    model_path: str | None


class LlamaDaemonManager:
    """Manages on-demand local `llama-server` processes over user-private Unix sockets."""

    def __init__(self, cfg: ZapiskiConfig) -> None:
        self.cfg = cfg
        self.run_dir = cfg.run_dir
        self.idle_seconds = int(os.environ.get("ZAPISKI_DAEMON_IDLE_SECS", str(DEFAULT_IDLE_SECONDS)))

    def _ensure_run_dir(self) -> None:
        self.run_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.run_dir, 0o700)
        except OSError:
            pass

    def _sock_path(self, role: str) -> Path:
        return self.run_dir / f"{role}.sock"

    def _meta_path(self, role: str) -> Path:
        return self.run_dir / f"{role}.json"

    def _lock_path(self, role: str) -> Path:
        return self.run_dir / f"{role}.lock"

    def _log_path(self, role: str) -> Path:
        return self.run_dir / f"{role}.log"

    def _read_meta(self, role: str) -> dict:
        mp = self._meta_path(role)
        if not mp.exists():
            return {}
        try:
            return json.loads(mp.read_text(encoding="utf-8"))
        except Exception:
            return {}

    def _model_path_for(self, role: str) -> Path:
        spec = self.cfg.embed_model if role == "embed" else self.cfg.rerank_model
        path = resolve_gguf_path(spec, self.cfg.models_dir)
        if path is None:
            raise DaemonError(
                f"Could not find local GGUF for {role} model ({spec}) in {self.cfg.models_dir}. "
                f"Run `zapiski doctor` to verify model paths."
            )
        return path

    def ensure_running(self, role: str) -> Path:
        """Return ready Unix socket path for `embed` or `rerank`, spawning lazily under an flock."""
        self._ensure_run_dir()
        sock_path = self._sock_path(role)
        model_path = self._model_path_for(role)

        # Fast path: already warm and serving the requested model
        if _health_ok(sock_path):
            meta = self._read_meta(role)
            if meta.get("model_path") == str(model_path):
                return sock_path

        llama_bin = shutil.which("llama-server")
        if not llama_bin:
            raise DaemonError("`llama-server` not found on PATH. Install llama.cpp via Homebrew (`brew install llama.cpp`).")

        with open(self._lock_path(role), "w") as lock_file:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
            try:
                # Re-check after acquiring lock (another parallel caller may have just started it)
                meta = self._read_meta(role)
                if _health_ok(sock_path):
                    if meta.get("model_path") == str(model_path):
                        return sock_path
                    # Model changed: stop old server first
                    self._stop_unlocked(role)
                else:
                    # Clean up stale socket/pid if process died
                    self._stop_unlocked(role)

                if role == "embed":
                    cmd = [
                        llama_bin,
                        "-m", str(model_path),
                        "--embeddings",
                        "--embd-normalize", "2",
                        "--host", str(sock_path),
                        "-c", "8192",
                        "-ub", "2048",
                        "-b", "4096",
                        "-np", "4",
                        "--no-webui",
                    ]
                elif role == "rerank":
                    cmd = [
                        llama_bin,
                        "-m", str(model_path),
                        "--reranking",
                        "--pooling", "rank",
                        "--host", str(sock_path),
                        "-c", "16384",
                        "-ub", "4096",
                        "-b", "4096",
                        "-np", "4",
                        "--no-webui",
                    ]
                else:
                    raise ValueError(f"Unknown daemon role: {role}")

                if self.idle_seconds > 0:
                    cmd.extend(["--sleep-idle-seconds", str(self.idle_seconds)])

                log_fh = open(self._log_path(role), "a", encoding="utf-8")
                try:
                    proc = subprocess.Popen(
                        cmd,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=log_fh,
                        start_new_session=True,
                    )
                finally:
                    log_fh.close()

                self._meta_path(role).write_text(
                    json.dumps(
                        {
                            "role": role,
                            "pid": proc.pid,
                            "model_path": str(model_path),
                            "socket": str(sock_path),
                            "started_at": time.time(),
                        },
                        indent=2,
                    ),
                    encoding="utf-8",
                )

                deadline = time.time() + 30.0
                while time.time() < deadline:
                    if proc.poll() is not None:
                        tail = ""
                        try:
                            tail = self._log_path(role).read_text(encoding="utf-8", errors="replace")[-600:]
                        except Exception:
                            pass
                        raise DaemonError(f"llama-server ({role}) exited early (code {proc.returncode}): {tail}")
                    if _health_ok(sock_path, timeout=1.0):
                        return sock_path
                    time.sleep(0.1)

                raise DaemonError(f"Timed out waiting for llama-server ({role}) on {sock_path}")
            finally:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)

    def _stop_unlocked(self, role: str) -> bool:
        meta = self._read_meta(role)
        pid = meta.get("pid")
        stopped = False
        if isinstance(pid, int) and _pid_alive(pid):
            try:
                os.kill(pid, signal.SIGTERM)
                stopped = True
                for _ in range(30):
                    if not _pid_alive(pid):
                        break
                    time.sleep(0.1)
                if _pid_alive(pid):
                    os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        sock_path = self._sock_path(role)
        if sock_path.exists():
            try:
                sock_path.unlink()
            except OSError:
                pass
        meta_path = self._meta_path(role)
        if meta_path.exists():
            try:
                meta_path.unlink()
            except OSError:
                pass
        return stopped

    def stop(self, roles: Sequence[str] = ("embed", "rerank")) -> dict[str, bool]:
        self._ensure_run_dir()
        results: dict[str, bool] = {}
        for role in roles:
            with open(self._lock_path(role), "w") as lock_file:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
                try:
                    results[role] = self._stop_unlocked(role)
                finally:
                    fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
        return results

    def status(self) -> list[DaemonRoleStatus]:
        out: list[DaemonRoleStatus] = []
        for role in ("embed", "rerank"):
            meta = self._read_meta(role)
            pid = meta.get("pid") if isinstance(meta.get("pid"), int) else None
            running = bool(pid and _pid_alive(pid))
            sock = self._sock_path(role)
            healthy = _health_ok(sock, timeout=1.0) if running else False
            out.append(
                DaemonRoleStatus(
                    role=role,
                    running=running,
                    healthy=healthy,
                    pid=pid if running else None,
                    socket=str(sock),
                    model_path=meta.get("model_path"),
                )
            )
        return out

    def format_query(self, query: str) -> str:
        if "qwen3-embedding" in self.cfg.embed_model.lower():
            return f"Instruct: Retrieve relevant documents for the given query\nQuery: {query}"
        return f"task: search result | query: {query}"

    def format_document(self, text: str, title: str | None = None) -> str:
        if "qwen3-embedding" in self.cfg.embed_model.lower():
            return f"{title}\n{text}" if title else text
        return f"title: {title or 'none'} | text: {text}"

    def embed_texts(self, texts: Sequence[str], *, batch_size: int = 24) -> np.ndarray:
        """Embed pre-formatted strings into L2-normalized float32 vectors.

        Text is never shortened. If a batch fails, its inputs are retried one at a time at full
        length; an input the model still rejects raises DaemonError naming its position.
        """
        if not texts:
            return np.zeros((0, 0), dtype=np.float32)
        sock = self.ensure_running("embed")
        all_vecs: list[list[float]] = []

        for i in range(0, len(texts), batch_size):
            batch = list(texts[i : i + batch_size])
            status, body = _unix_request(sock, "POST", "/v1/embeddings", {"input": batch}, timeout=120.0)
            if status == 200:
                parsed = json.loads(body)
                data = sorted(parsed["data"], key=lambda x: x["index"])
                all_vecs.extend(item["embedding"] for item in data)
                continue
            for offset, item in enumerate(batch):
                st2, b2 = _unix_request(sock, "POST", "/v1/embeddings", {"input": [item]}, timeout=120.0)
                if st2 != 200:
                    raise DaemonError(
                        f"Embedding failed for input {i + offset} ({len(item)} chars, HTTP {st2}): {b2[:300]}"
                    )
                all_vecs.append(json.loads(b2)["data"][0]["embedding"])

        arr = np.asarray(all_vecs, dtype=np.float32)
        norms = np.linalg.norm(arr, axis=1, keepdims=True)
        norms = np.where(norms > 1e-12, norms, 1.0)
        return arr / norms

    def embed_query(self, query: str) -> np.ndarray:
        return self.embed_texts([self.format_query(query)], batch_size=1)[0]

    def rerank(self, query: str, documents: Sequence[str], *, batch_size: int = 16) -> list[float]:
        """Score (query, document) pairs using Qwen3-Reranker via `/v1/rerank`.

        Query and documents are sent in full. A failed batch is retried one document at a time;
        a document the model still rejects raises DaemonError.
        """
        if not documents:
            return []
        sock = self.ensure_running("rerank")
        scores = [0.0] * len(documents)

        for start in range(0, len(documents), batch_size):
            batch = list(documents[start : start + batch_size])
            status, body = _unix_request(
                sock, "POST", "/v1/rerank", {"query": query, "documents": batch}, timeout=120.0
            )
            if status == 200:
                for item in json.loads(body).get("results") or []:
                    idx = int(item["index"])
                    if 0 <= idx < len(batch):
                        scores[start + idx] = float(item.get("relevance_score", 0.0))
                continue
            for offset, doc_txt in enumerate(batch):
                st2, b2 = _unix_request(
                    sock, "POST", "/v1/rerank", {"query": query, "documents": [doc_txt]}, timeout=120.0
                )
                res = json.loads(b2).get("results") if st2 == 200 else None
                if not res:
                    raise DaemonError(
                        f"Rerank failed for document {start + offset} ({len(doc_txt)} chars, HTTP {st2}): {b2[:300]}"
                    )
                scores[start + offset] = float(res[0].get("relevance_score", 0.0))

        return scores
