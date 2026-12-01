export const CREATE_TURN_EXECUTION_LUA = `
local recordExists = redis.call('EXISTS', KEYS[1])
local currentIdentity = redis.call('HGET', KEYS[1], 'immutableIdentity')
if currentIdentity then
  if currentIdentity == ARGV[1] then return 2 end
  return 0
end
if recordExists == 1 then return -1 end

redis.call('HSET', KEYS[1],
  'immutableIdentity', ARGV[1],
  'invocationId', ARGV[2],
  'parentInvocationId', ARGV[3],
  'threadId', ARGV[4],
  'userId', ARGV[5],
  'catId', ARGV[6],
  'executionKind', ARGV[7],
  'startedAt', ARGV[8],
  'causal', ARGV[9],
  'status', 'running',
  'endedAt', '',
  'terminalReason', '')
redis.call('SADD', KEYS[2], ARGV[2])
redis.call('SADD', KEYS[3], ARGV[2])
return 1
`;

export const TERMINALIZE_TURN_EXECUTION_LUA = `
local current = redis.call('HGET', KEYS[1], 'status')
if not current then return -1 end
if current ~= 'running' then return 0 end

redis.call('HSET', KEYS[1],
  'status', ARGV[1],
  'endedAt', ARGV[2],
  'terminalReason', ARGV[3])
redis.call('SREM', KEYS[2], ARGV[4])
return 1
`;

/** Provenance append is separate from immutable admission identity and terminal state. */
export const RECORD_TURN_EXECUTION_SESSION_BINDING_LUA = `
local current = redis.call('HGET', KEYS[1], 'status')
if not current then return -1 end
if redis.call('HGET', KEYS[1], 'userId') ~= ARGV[1]
  or redis.call('HGET', KEYS[1], 'threadId') ~= ARGV[2]
  or redis.call('HGET', KEYS[1], 'catId') ~= ARGV[3] then return -2 end
local raw = redis.call('HGET', KEYS[1], 'sessionBindings')
local bindings = {}
if raw and raw ~= '' then bindings = cjson.decode(raw) end
local incoming = cjson.decode(ARGV[4])
for _, binding in ipairs(bindings) do
  if binding.managedSessionId == incoming.managedSessionId
    and binding.runtimeSessionId == incoming.runtimeSessionId
    and binding.executionFingerprint == incoming.executionFingerprint then return 2 end
end
if current ~= 'running' then return 0 end
if incoming.observedAt < tonumber(redis.call('HGET', KEYS[1], 'startedAt')) then return -3 end
table.insert(bindings, incoming)
redis.call('HSET', KEYS[1], 'sessionBindings', cjson.encode(bindings))
return 1
`;
