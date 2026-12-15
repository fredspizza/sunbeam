import assert from 'node:assert/strict';
import { hiddenWithToolCalls } from '../../src/chat/webview/toolVisibility';

suite('hidden tool calls (#81, #231)', () => {
  test('every tool call hides, whatever its status', () => {
    for (const status of ['pending', 'in_progress', 'completed', 'failed', undefined])
      assert.equal(hiddenWithToolCalls({ id: 't', kind: 'tool', status }), true, String(status));
  });

  test('a permission request hides once answered; a pending one stays (#162)', () => {
    assert.equal(hiddenWithToolCalls({ id: 'p', kind: 'permission', status: 'pending' }), false);
    assert.equal(hiddenWithToolCalls({ id: 'p', kind: 'permission', status: 'answered' }), true);
  });

  test('other items are not affected', () => {
    for (const kind of ['user', 'agent', 'thought', 'plan', 'walkthrough', 'elicitation'])
      assert.equal(hiddenWithToolCalls({ id: 'x', kind }), false, kind);
    assert.equal(hiddenWithToolCalls(undefined), false);
  });
});
