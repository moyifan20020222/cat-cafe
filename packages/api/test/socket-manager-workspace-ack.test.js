import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SocketManager } from '../dist/infrastructure/websocket/SocketManager.js';

describe('SocketManager workspace acknowledgement broadcast', () => {
  it('publishes a private question only to the authenticated owner even when two users share a Thread room', () => {
    const received = { owner: [], other: [] };
    const rooms = { owner: ['thread:default', 'user:owner'], other: ['thread:default', 'user:other'] };
    const manager = {
      io: {
        to(room) {
          return {
            emit(event, data) {
              for (const user of Object.keys(rooms))
                if (rooms[user].includes(room)) received[user].push({ event, data });
            },
          };
        },
      },
    };
    for (const type of ['text', 'system_info'])
      SocketManager.prototype.emitAgentMessageToUser.call(
        manager,
        'owner',
        { type, catId: 'codex', content: 'private question', timestamp: 1 },
        'default',
      );
    assert.equal(received.owner.length, 2);
    assert.equal(received.other.length, 0);
    assert.ok(received.owner.every((item) => item.data.threadId === 'default' && item.data.seq === undefined));
  });
  it('returns partial client receipts even when another client times out', async () => {
    const receipts = [{ status: 'applied', eventId: 'event-1' }];
    const calls = [];
    const manager = {
      io: {
        to(room) {
          calls.push({ kind: 'room', room });
          return {
            timeout(timeoutMs) {
              calls.push({ kind: 'timeout', timeoutMs });
              return {
                emit(event, data, callback) {
                  calls.push({ kind: 'emit', event, data });
                  callback(new Error('one client timed out'), receipts);
                  return true;
                },
              };
            },
          };
        },
      },
    };

    const result = await SocketManager.prototype.broadcastToRoomWithAck.call(
      manager,
      'workspace:global',
      'workspace:navigate',
      { eventId: 'event-1' },
      250,
    );

    assert.deepEqual(result, receipts);
    assert.deepEqual(calls, [
      { kind: 'room', room: 'workspace:global' },
      { kind: 'timeout', timeoutMs: 250 },
      { kind: 'emit', event: 'workspace:navigate', data: { eventId: 'event-1' } },
    ]);
  });

  it('normalizes a missing acknowledgement array to empty', async () => {
    const manager = {
      io: {
        to() {
          return {
            timeout() {
              return {
                emit(_event, _data, callback) {
                  callback(null, undefined);
                  return true;
                },
              };
            },
          };
        },
      },
    };

    assert.deepEqual(
      await SocketManager.prototype.broadcastToRoomWithAck.call(manager, 'workspace:global', 'workspace:navigate', {}),
      [],
    );
  });
});
