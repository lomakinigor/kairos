const test = require('node:test');
const assert = require('node:assert/strict');
const { editingMenuItems } = require('../lib/edit-menu');

test('right-click in an editable field offers familiar mouse editing actions', () => {
  assert.deepEqual(editingMenuItems({ isEditable: true }).filter(item => item.role).map(item => item.role),
    ['undo', 'redo', 'cut', 'copy', 'paste', 'delete', 'selectAll']);
});

test('right-click on selected output offers copy without a paste action', () => {
  assert.deepEqual(editingMenuItems({ isEditable: false, selectionText: 'cake' }).map(item => item.role), ['copy']);
  assert.deepEqual(editingMenuItems({ isEditable: false, selectionText: '' }), []);
});
