"use strict";
// Bujo Equals — "- = text" list items get an "=" bullet.
// The file keeps a real Markdown list item, so Enter, indent, folding and
// Reading mode are all Obsidian's own list behaviour.
const { Plugin } = require("obsidian");
const { syntaxTree } = require("@codemirror/language");
const { EditorState, RangeSetBuilder } = require("@codemirror/state");
const { EditorView, Decoration, ViewPlugin } = require("@codemirror/view");

// "- = text" -> "=" bullet, "- o text" -> "o" bullet.
const EQ_ITEM = /^(\s*-[ \t]+)([=o]) /;
const MARK_CLASS = { "=": "bbe-eq", o: "bbe-o" };
const markLine = Object.fromEntries(Object.entries(MARK_CLASS).map(([k, c]) => [k, Decoration.line({ class: c })]));
const hide = Decoration.replace({});

// Typing "= " or "o " at the start of a line (blank or not) turns it into "- = " / "- o ".
// Code blocks, math and frontmatter are left alone.
const RAW_BLOCK = /codeblock|math|frontmatter/i;
const markerToItem = EditorState.transactionFilter.of((tr) => {
  if (!tr.isUserEvent("input.type")) return tr;
  const head = tr.state.selection.main.head;
  const line = tr.state.doc.lineAt(head);
  const m = /^(\s*)[=o] $/.exec(line.text.slice(0, head - line.from));
  if (!m) return tr;
  const at = line.from + m[1].length;
  if (RAW_BLOCK.test(syntaxTree(tr.startState).resolveInner(at, 1).name)) return tr;
  return [tr, { changes: { from: at, insert: "- " }, sequential: true }];
});

// Live Preview: tag "- = " lines and hide the "= " (the bullet draws "=").
const eqItems = ViewPlugin.fromClass(class {
  constructor(view) { this.build(view); }
  update(u) { if (u.docChanged || u.viewportChanged) this.build(u.view); }
  build(view) {
    const all = new RangeSetBuilder(), hidden = new RangeSetBuilder();
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to; ) {
        const line = view.state.doc.lineAt(pos);
        const m = EQ_ITEM.exec(line.text);
        if (m) {
          const at = line.from + m[1].length;
          all.add(line.from, line.from, markLine[m[2]]);
          all.add(at, at + 2, hide);
          hidden.add(at, at + 2, hide);
        }
        pos = line.to + 1;
      }
    }
    this.decorations = all.finish();
    this.hidden = hidden.finish();
  }
}, {
  decorations: (p) => p.decorations,
  // Backspace removes the hidden "= " in one go -> back to a plain "-" item.
  provide: (p) => EditorView.atomicRanges.of((v) => v.plugin(p)?.hidden ?? Decoration.none),
});

module.exports = class BujoEquals extends Plugin {
  onload() {
    this.registerEditorExtension([markerToItem, eqItems]);
    // Reading mode: strip the leading "= " and tag the <li>.
    this.registerMarkdownPostProcessor((el) => {
      for (const li of el.querySelectorAll("li:not(.task-list-item)")) {
        const host = li.querySelector(":scope > p") ?? li;
        const t = [...host.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
        const m = t && /^\s*([=o]) /.exec(t.textContent);
        if (!m) continue;
        t.textContent = t.textContent.slice(m[0].length);
        li.addClass(MARK_CLASS[m[1]]);
      }
    });
  }
};
