export function taskRail(root, button, select) {
    root.setAttribute('role', 'tablist');
    root.setAttribute('aria-label', '优化任务');
    let signature = '', active = '';
    function part(tag, kind, text) {
        const element = document.createElement(tag);
        element.className = 'llm-io-task-' + kind;
        element.textContent = text;
        return element;
    }
    return (rows, selected) => {
        const next = JSON.stringify(rows.map(r => [r.id, r.name, r.text]));
        if (next === signature && selected === active)
            return;
        active = selected;
        if (next !== signature) {
            signature = next;
            const left = root.scrollLeft;
            root.replaceChildren(...rows.map(({ id, name, text }, index) => {
                const item = button('', () => { select(id); item.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); });
                item.setAttribute('role', 'tab');
                item.title = text || name || '参考图片';
                item.append(part('span', 'number', String(index + 1)), part('span', 'text', name || '任务' + (index + 1)), part('small', 'preview', text || '参考图片'));
                item.onkeydown = event => {
                    const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                    if (!offset)
                        return;
                    event.preventDefault();
                    event.stopPropagation();
                    const target = root.children[(index + offset + rows.length) % rows.length];
                    target.focus();
                    target.click();
                };
                return item;
            }));
            root.scrollLeft = left;
        }
        rows.forEach((row, i) => {
            const item = root.children[i];
            item.setAttribute('aria-selected', String(row.id === selected));
            item.tabIndex = row.id === selected ? 0 : -1;
        });
    };
}
