function editingMenuItems(params) {
  if (!params?.isEditable) return params?.selectionText ? [{ label: 'Копировать', role: 'copy' }] : [];
  return [
    { label: 'Отменить', role: 'undo' },
    { label: 'Повторить', role: 'redo' },
    { type: 'separator' },
    { label: 'Вырезать', role: 'cut' },
    { label: 'Копировать', role: 'copy' },
    { label: 'Вставить', role: 'paste' },
    { label: 'Удалить', role: 'delete' },
    { type: 'separator' },
    { label: 'Выделить всё', role: 'selectAll' },
  ];
}

module.exports = { editingMenuItems };
