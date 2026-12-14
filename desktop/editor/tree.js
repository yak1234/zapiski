// Left-hand file tree of the opened folder, built from window.zapiskiEditor.listTree() (flat, sorted entries).
// Folders fold open and closed; ★ marks the main file; ● marks files with unsaved changes.

// Flat [{path, dir, symlink?}] → nested nodes [{name, path, dir, symlink, children}] with folders first.
export function buildTree(entries) {
  const root = { children: [] };
  const byPath = new Map([['', root]]);
  for (const e of entries) {
    const slash = e.path.lastIndexOf('/');
    const parentPath = slash < 0 ? '' : e.path.slice(0, slash);
    const parent = byPath.get(parentPath) ?? root;
    const node = { name: e.path.slice(slash + 1), path: e.path, dir: !!e.dir, symlink: !!e.symlink, children: [] };
    parent.children.push(node);
    if (node.dir && !node.symlink) byPath.set(node.path, node);
  }
  const sort = (nodes) => {
    nodes.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name)));
    for (const n of nodes) sort(n.children);
  };
  sort(root.children);
  return root.children;
}

export class FileTree {
  constructor(container, { onOpen, onConvert }) {
    this.el = container;
    this.onOpen = onOpen;
    this.onConvert = onConvert;
    // Right-click on a .md / .tex / .docx file: "Convert to ..." (pandoc) into the other two formats.
    this.el.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('[data-path]');
      this.closeMenu();
      if (!row || row.dataset.dir === '1' || !this.onConvert) return;
      const m = /\.(md|tex|docx)$/i.exec(row.dataset.path);
      if (!m) return;
      e.preventDefault();
      const p = row.dataset.path;
      const menu = document.createElement('div');
      menu.className = 'tree-menu';
      menu.style.left = `${e.clientX}px`;
      menu.style.top = `${e.clientY}px`;
      for (const to of ['md', 'tex', 'docx'].filter((x) => x !== m[1].toLowerCase())) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = `Convert to ${to}`;
        b.addEventListener('click', () => { this.closeMenu(); this.onConvert(p, to); });
        menu.append(b);
      }
      document.body.append(menu);
      this.menu = menu;
      const away = (ev) => { if (!menu.contains(ev.target)) { this.closeMenu(); document.removeEventListener('mousedown', away, true); } };
      document.addEventListener('mousedown', away, true);
    });
    this.nodes = [];
    this.expanded = new Set();
    this.mainFile = null;
    this.active = null;
    this.dirty = new Set();
    this.el.addEventListener('click', (e) => {
      const row = e.target.closest('[data-path]');
      if (!row) return;
      const p = row.dataset.path;
      if (row.dataset.dir === '1') {
        if (this.expanded.has(p)) this.expanded.delete(p); else this.expanded.add(p);
        this.render();
      } else {
        this.onOpen(p);
      }
    });
  }

  closeMenu() { this.menu?.remove(); this.menu = null; }

  setEntries(entries) { this.nodes = buildTree(entries); this.render(); }
  setMainFile(p) { this.mainFile = p; this.render(); }
  setDirty(paths) { this.dirty = new Set(paths); this.render(); }

  setActive(p) {
    this.active = p;
    // Open the folders on the way to the active file.
    if (p) {
      const parts = p.split('/');
      for (let i = 1; i < parts.length; i++) this.expanded.add(parts.slice(0, i).join('/'));
    }
    this.render();
  }

  render() {
    const frag = document.createDocumentFragment();
    const add = (nodes, depth) => {
      for (const n of nodes) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'tree-row' + (n.dir ? ' dir' : '') + (n.path === this.active ? ' on' : '');
        row.dataset.path = n.path;
        row.dataset.dir = n.dir && !n.symlink ? '1' : '0';
        row.style.paddingLeft = `${8 + depth * 14}px`;
        row.title = n.symlink ? `${n.path} (symbolic link)` : n.path;

        const caret = document.createElement('span');
        caret.className = 'caret';
        caret.textContent = n.dir && !n.symlink ? (this.expanded.has(n.path) ? '▾' : '▸') : '';
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = n.name + (n.dir ? '/' : '');
        row.append(caret, name);
        if (n.symlink) { const s = document.createElement('span'); s.className = 'tag'; s.textContent = '↗'; row.append(s); }
        if (n.path === this.mainFile) { const s = document.createElement('span'); s.className = 'star'; s.title = 'Main file'; s.textContent = '★'; row.append(s); }
        if (this.dirty.has(n.path)) { const s = document.createElement('span'); s.className = 'dirty'; s.title = 'Unsaved changes'; s.textContent = '●'; row.append(s); }
        frag.append(row);
        if (n.dir && !n.symlink && this.expanded.has(n.path)) add(n.children, depth + 1);
      }
    };
    add(this.nodes, 0);
    this.el.replaceChildren(frag);
  }
}
