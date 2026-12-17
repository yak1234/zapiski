"""The reader's Markdown line map (src/zapiski/ui/reader.js), run through `node` with the vendored markdown-it.

Every rendered block must carry the source lines it came from, so `#docid:line` lands on the right block.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

UI = Path(__file__).resolve().parent.parent / "src" / "zapiski" / "ui"
NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(NODE is None, reason="node is not installed; the reader line map is JavaScript")

SAMPLE = "\n".join(
    [
        "---",  # 1
        'title: "Sample"',  # 2
        "---",  # 3
        "",  # 4
        "# Heading",  # 5
        "",  # 6
        "Para line one",  # 7
        "continues here[^1] <b>raw</b> https://example.org",  # 8
        "",  # 9
        "- item a",  # 10
        "- item b",  # 11
        "",  # 12
        "> quote",  # 13
        "> more",  # 14
        "",  # 15
        "| a | b |",  # 16
        "|---|---|",  # 17
        "| 1 | 2 |",  # 18
        "",  # 19
        "[^1]: The note",  # 20
        "",  # 21
        "مرحبا بالعالم",  # 22
        "",  # 23
        "```",  # 24
        "code",  # 25
        "```",  # 26
    ]
)

RUNNER = r"""
const ui = process.argv[process.argv.length - 1];
const R = require(ui + "/reader.js");
const md = R.createMarkdown(require(ui + "/vendor/markdown-it.min.js"), require(ui + "/vendor/markdown-it-footnote.min.js"));
const input = JSON.parse(require("fs").readFileSync(0, "utf8"));
const parsed = R.parseBlocks(md, input.text, input.firstLine);
const out = {
  blocks: parsed.blocks.map((b) => ({ ls: b.ls, le: b.le, kind: b.kind, ranges: b.ranges })),
  html: parsed.blocks.map((_, i) => R.renderBlocks(md, parsed, i, i + 1)),
  find: Object.fromEntries(input.find.map((n) => [n, R.blockForLine(parsed.blocks, n)])),
};
process.stdout.write(JSON.stringify(out));
"""


def _run(text: str, first_line: int = 1, find: list[int] | None = None) -> dict:
    proc = subprocess.run(
        [NODE, "-e", RUNNER, str(UI)],
        input=json.dumps({"text": text, "firstLine": first_line, "find": find or []}),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


def test_blocks_carry_their_source_lines():
    out = _run(SAMPLE)
    got = [(b["kind"], b["ls"], b["le"]) for b in out["blocks"]]
    assert got == [
        ("frontmatter", 1, 3),
        ("heading", 5, 5),
        ("paragraph", 7, 8),
        ("bullet_list", 10, 11),
        ("blockquote", 13, 14),
        ("table", 16, 18),
        ("paragraph", 22, 22),
        ("fence", 24, 26),
        ("footnote_block", 20, 20),
    ]
    assert out["blocks"][-1]["ranges"] == [[20, 20]]


def test_rendered_html_has_line_attributes_and_auto_direction():
    out = _run(SAMPLE)
    html = out["html"]
    assert 'data-ls="5" data-le="5"' in html[1] and html[1].startswith("<h1")
    assert 'data-ls="11" data-le="11"' in html[3]  # the second list item maps to its own line
    assert html[0].startswith("<pre class=\"frontmatter\"") and 'title: &quot;Sample&quot;' in html[0]
    assert 'dir="auto"' in html[6] and "مرحبا بالعالم" in html[6]
    assert html[7].startswith("<pre") and 'data-ls="24"' in html[7].split(">")[0]
    assert 'data-ls="20"' in html[8] and "The note" in html[8]
    assert all('data-b="%d"' % i in h for i, h in enumerate(html))


def test_raw_html_is_escaped_and_links_open_outside():
    html = _run(SAMPLE)["html"][2]
    assert "&lt;b&gt;raw&lt;/b&gt;" in html and "<b>" not in html
    assert '<a href="https://example.org" target="_blank" rel="noopener noreferrer">' in html
    assert 'href="#fn1"' in html  # footnote reference


def test_line_lookup_finds_the_containing_block():
    out = _run(SAMPLE, find=[1, 5, 8, 9, 11, 17, 20, 22, 25, 99])
    f = {int(k): v for k, v in out["find"].items()}
    assert f[1] == 0
    assert f[5] == 1
    assert f[8] == 2
    assert f[9] == 3  # blank line: the next block
    assert f[11] == 3
    assert f[17] == 5
    assert f[20] == 8  # footnote definition lives in the footnote block
    assert f[22] == 6
    assert f[25] == 7
    assert f[99] == 8  # past the end: the last block


def test_first_line_offset_shifts_every_range():
    out = _run("# A\n\ntext", first_line=100)
    assert [(b["ls"], b["le"]) for b in out["blocks"]] == [(100, 100), (102, 102)]


def test_long_document_maps_every_block_in_order():
    lines = []
    for i in range(1, 20001):
        lines.append(f"## Section {i}" if i % 10 == 1 else f"Line {i} of the long book.")
        if i % 10 == 5:
            lines.append("")
    text = "\n".join(lines)
    out = _run(text, find=[8274])
    starts = [b["ls"] for b in out["blocks"]]
    assert starts == sorted(starts)
    idx = out["find"]["8274"]
    b = out["blocks"][idx]
    assert b["ls"] <= 8274 <= b["le"]
    assert sum(1 for _ in out["blocks"]) > 3000


def _classify(hrefs: list[str]) -> list[dict]:
    script = 'const R = require(process.argv[1] + "/reader.js"); console.log(JSON.stringify(JSON.parse(process.argv[2]).map(R.classifyHref)));'
    out = subprocess.run([NODE, "-e", script, str(UI), json.dumps(hrefs)], capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def test_link_classification_guards_the_app_window():
    got = _classify(["#fn1", "https://x.org/a", "http://x.org", "www.doi.org/10.1017/pan.2022.10", "/docs/models/qwen3.8.md", "other.md", ""])
    assert [g["kind"] for g in got] == ["anchor", "external", "external", "external", "block", "block", "block"]
    assert got[3]["href"] == "https://www.doi.org/10.1017/pan.2022.10"


def test_desktop_blocks_same_origin_path_navigation():
    main = (Path(__file__).resolve().parent.parent / "desktop" / "main.js").read_text(encoding="utf-8")
    guard = main[main.index('"will-navigate"'):]
    guard = guard[: guard.index("});")]
    assert 'pathname' in guard and 'path !== "/"' in guard and "preventDefault" in guard


def test_readwise_multiline_cells_keep_row_locations():
    source = "|\n Chapter\n |\n Page\n |\n| --- | --- |\n|\n 1.\n\n *Printing*\n |\n 27\n |"
    result = _run(source, first_line=261)
    assert result["blocks"][0]["kind"] == "table"
    html = result["html"][0]
    assert '<tr data-ls="267" data-le="273"' in html
    assert "<em>Printing</em>" in html
    assert "<table" not in _run(source[:-1])["html"][0]
