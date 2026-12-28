import { createRenderer, h, markRaw, type Component } from '@vue/runtime-core';
import type { Block, PluginSDK } from '../../domain-sdk/platform/index.js';

// Vue owns components, refs, computed values, lifecycle and keyed reconciliation.
// Only a flat array of protocol blocks leaves this Worker. Text, HTML attributes,
// event listeners and target URLs are deliberately not part of this renderer.
export const block = (key: string, value: Block) => h('ferae-block', { key, value });

interface Node {
  kind: 'root' | 'anchor' | 'block';
  parent: Node | null;
  children: Node[];
  value?: Block;
}
const make = (kind: Node['kind']): Node => markRaw({ kind, parent: null, children: [] });

export function mount(ui: Pick<PluginSDK, 'render'>, component: Component) {
  const root = make('root');
  let scheduled = false;
  let active = true;

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!active) return;
      const result: Block[] = [];
      for (const child of root.children) {
        if (child.kind === 'anchor') continue;
        if (!child.value) throw new Error('Empty block');
        result.push(child.value);
      }
      ui.render(result);
    });
  }

  function detach(node: Node) {
    if (!node.parent) return;
    const children = node.parent.children;
    children.splice(children.indexOf(node), 1);
    node.parent = null;
    schedule();
  }

  const renderer = createRenderer<Node, Node>({
    createElement(type) {
      if (type !== 'ferae-block') throw new Error('Only SDK blocks can be rendered');
      return make('block');
    },
    // Vue uses comments and empty text as fragment boundaries.
    createComment: () => make('anchor'),
    createText(text) {
      if (text !== '') throw new Error('Use a text block');
      return make('anchor');
    },
    setElementText() { throw new Error('Use a text block'); },
    setText() { throw new Error('Use a text block'); },
    patchProp(node, key, _old, value) {
      if (node.kind !== 'block' || key !== 'value') throw new Error('Unsupported block property');
      node.value = value;
      schedule();
    },
    insert(node, parent, anchor) {
      if (parent !== root) throw new Error('Blocks cannot have children');
      if (node === anchor) return;
      detach(node);
      const index = anchor ? parent.children.indexOf(anchor) : parent.children.length;
      if (index === -1) throw new Error('Unknown insertion point');
      parent.children.splice(index, 0, node);
      node.parent = parent;
      schedule();
    },
    parentNode: node => node.parent,
    nextSibling(node) {
      const children = node.parent?.children;
      return children?.[children.indexOf(node) + 1] ?? null;
    },
    remove: detach,
  });
  const app = renderer.createApp(component);
  app.mount(root);
  return () => {
    active = false;
    app.unmount();
  };
}
