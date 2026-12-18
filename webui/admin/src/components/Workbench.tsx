import React, { useEffect, useRef, useState } from 'react';
import { NAV_TREE, navigate, type RouteId } from '../router.js';
import { useTheme } from '../theme.js';

const paths: Record<RouteId, string> = {
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  chat: 'M4 4h16v13H9l-5 4zM8 9h8M8 13h5',
  channels: 'M3 5h18v5H3zM3 14h18v5H3zM7 7.5h1M7 16.5h1',
  balances: 'M20 8H5a2 2 0 0 1 0-4h13v4M3 6v12q0 2 2 2h15V8M21 12h-6v4h6z',
  keys: 'M14 13a6 6 0 1 0-3-3l-8 8v3h4v-3h3zM16 8h.1',
  aliases: 'M3 6h4q3 0 5 6t5 6h4m-3-3 3 3-3 3M3 18h4l2-2m6-9 2-1h4l-3-3m3 3-3 3',
  catalog: 'M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5',
  routing: 'M3 10h4v4H3zM17 3h4v4h-4zM17 17h4v4h-4zM7 12h5V5h5m-5 7v7h5',
  logs: 'M5 3h14v18H5zM8 8h8M8 12h8M8 16h5',
  usage: 'M3 3v18h18M8 16v-5m5 5V5m5 11V8',
  plugins: 'M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v4',
  settings: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z',
  system: 'M12 2 3 6v5q0 7 9 11 9-4 9-11V6zM8 12l3 3 5-6',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 4 3q-1 0-1 2m0 3h.1',
};

export function NavIcon({ id }: { id: RouteId }) {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[id]} />
  </svg>;
}

export const destinations = NAV_TREE.flatMap(node => node.kind === 'item'
  ? [{ ...node.item, group: '工作台' }]
  : node.items.map(item => ({ ...item, group: node.label })));

export function CommandMenu() {
  const { resolved, setMode } = useTheme();
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const commands = [
    ...destinations.map(({ id, label, group }) => ({ id, label, group, run: () => navigate(id) })),
    { id: 'weekly', label: '近七天用量', group: '快捷操作', run: () => navigate('usage', { range: '7d' }) },
    { id: 'theme', label: '切换明暗', group: '快捷操作', run: () => setMode(resolved === 'dark' ? 'light' : 'dark') },
    { id: 'auto', label: '跟随系统', group: '快捷操作', run: () => setMode('system') },
  ].filter(item => `${item.label} ${item.group} ${item.id}`.includes(query.trim().toLowerCase()));

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k' || event.repeat) return;
      event.preventDefault();
      const panel = dialog.current;
      if (panel?.open) panel.close();
      else if (!document.querySelector('[aria-modal="true"], .ag-sidebar.is-open')) panel?.showModal();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  useEffect(() => {
    if (dialog.current?.open) dialog.current.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [index, query]);

  function choose(i: number) {
    const item = commands[i];
    if (!item) return;
    dialog.current?.close();
    item.run();
  }

  return <>
    <button type="button" className="ag-btn ag-btn-sm ag-command-trigger" onClick={() => dialog.current?.showModal()}>
      快捷跳转 <kbd>⌘ / Ctrl K</kbd>
    </button>
    <dialog className="ag-command" ref={dialog} aria-label="快捷跳转"
      onClose={() => { setQuery(''); setIndex(0); }}
      onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
      <div>
        <input className="ag-input" role="combobox" aria-expanded="true" aria-controls="ag-options"
          aria-activedescendant={commands.length ? `ag-option-${index}` : undefined}
          aria-label="搜索页面或操作" placeholder="搜索页面或操作…" value={query}
          onChange={e => { setQuery(e.target.value); setIndex(0); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || !commands.length) return;
            if (e.key === 'Enter') choose(index);
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + commands.length) % commands.length);
            }
          }} />
        <div id="ag-options" role="listbox" aria-label="匹配结果">
          {commands.map((item, i) => <React.Fragment key={item.id}>
            {commands[i - 1]?.group !== item.group && <div className="ag-command-group" role="presentation">{item.group}</div>}
            <button id={`ag-option-${i}`} tabIndex={-1}
            role="option" aria-selected={index === i} onClick={() => choose(i)}>
            {item.label}{index === i && <kbd>↵</kbd>}
            </button>
          </React.Fragment>)}
          {!commands.length && <div className="ag-empty">无匹配项</div>}
        </div>
        <footer><kbd>↑ ↓</kbd> 选择　<kbd>Enter</kbd> 打开　<kbd>Esc</kbd> 关闭</footer>
      </div>
    </dialog>
  </>;
}
