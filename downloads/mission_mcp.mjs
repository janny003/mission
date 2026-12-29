import { readFile } from 'node:fs/promises';
import { basename, join, dirname, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

const snapshotPath = process.argv[2];
if (!snapshotPath || !isAbsolute(snapshotPath) || basename(snapshotPath) !== 'missions.json') {
  process.stderr.write('Usage: node mission_mcp.mjs <absolute path to missions.json>\n');
  process.exit(1);
}

const queryTool = {
  name: 'list_missions',
  description: 'Read Mission schedules and tasks, including project names. Use source account for the currently signed-in account or guest for the local guest data. Dates use the calendar dates shown in Mission. Results are sorted by date.',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      source: { type: 'string', enum: ['guest', 'account'], default: 'guest' },
      from: { type: 'string', format: 'date', description: 'First calendar date, inclusive' },
      through: { type: 'string', format: 'date', description: 'Last calendar date, inclusive' },
      status: { type: 'string', enum: ['todo', 'inProgress', 'done'] },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
      offset: { type: 'integer', minimum: 0, default: 0 },
    },
    additionalProperties: false,
  },
};

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function periodEnd(mission) {
  const [year, month, day] = mission.date.split('-').map(Number);
  switch (mission.period) {
    case 'weekly': return new Date(Date.UTC(year, month - 1, day + 6)).toISOString().slice(0, 10);
    case 'monthly': return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    case 'yearly': return year + '-12-31';
    default: return isDate(mission.endDate) ? mission.endDate : mission.date;
  }
}

async function readSnapshot() {
  let raw;
  try {
    raw = await readFile(snapshotPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Mission briefly moves the latest snapshot to its backup while saving.
    raw = await readFile(join(dirname(snapshotPath), 'missions.backup.json'), 'utf8');
  }
  const snapshot = JSON.parse(raw);
  if (![1, 2, 3].includes(snapshot?.version) || !Array.isArray(snapshot.missions) ||
      (snapshot.version >= 2 && !Array.isArray(snapshot.projects))) {
    throw new Error('Invalid Mission snapshot');
  }
  return snapshot;
}

// The running Mission app writes where its loopback bridge listens.
async function bridgeLocator() {
  const locatorPath = join(dirname(snapshotPath), 'codex-account-bridge.json');
  const { port, token } = JSON.parse(await readFile(locatorPath, 'utf8'));
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('Invalid Mission account bridge locator');
  }
  return { url: 'http://127.0.0.1:' + port + '/missions', token };
}

async function readAccountSnapshot() {
  const { url, token } = await bridgeLocator();
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: AbortSignal.timeout(2500),
  });
  if (response.status === 409) return null;
  if (!response.ok) throw new Error('Mission account bridge request failed');
  const snapshot = await response.json();
  if (snapshot?.version !== 3 || !Array.isArray(snapshot.missions) ||
      !Array.isArray(snapshot.projects)) {
    throw new Error('Invalid Mission account data');
  }
  return snapshot;
}

async function listMissions(args = {}) {
  const { source = 'guest', from, through, status, limit = 25, offset = 0 } = args;
  if (!queryTool.inputSchema.properties.source.enum.includes(source)) {
    return toolResult('Choose guest or account as the Mission source.', true);
  }
  if ((from !== undefined && !isDate(from)) ||
      (through !== undefined && !isDate(through)) ||
      (from && through && from > through) ||
      (status !== undefined && !queryTool.inputSchema.properties.status.enum.includes(status)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0) {
    return toolResult('Use valid YYYY-MM-DD dates in order, a supported status, a limit of 1–100, and a nonnegative offset.', true);
  }

  let snapshot;
  try {
    snapshot = source === 'account' ? await readAccountSnapshot() : await readSnapshot();
  } catch {
    if (source === 'account') {
      return toolResult('The Mission account bridge is unavailable. Open the Windows Mission build with Codex support and sign in.', true);
    }
    return toolResult('Mission data could not be read. Check the configured missions.json path and whether Mission has saved a record.', true);
  }

  if (snapshot === null) {
    return toolResult('Mission has no ready signed-in account data. Sign in and wait for Mission to load the account.', true);
  }

  const projects = new Map((snapshot.projects ?? []).filter(
    project => typeof project?.id === 'string' && typeof project.name === 'string',
  ).map(project => [project.id, project.name]));
  const missions = snapshot.missions.filter(
    mission => isDate(mission?.date) && typeof mission.title === 'string',
  ).map(mission => ({
    title: mission.title,
    date: mission.date,
    through: periodEnd(mission),
    time: typeof mission.time === 'string' ? mission.time : null,
    status: queryTool.inputSchema.properties.status.enum.includes(mission.status)
      ? mission.status : (mission.completedAt ? 'done' : 'todo'),
    project: projects.get(mission.projectId) ?? null,
  })).filter(mission =>
    (!from || mission.through >= from) &&
    (!through || mission.date <= through) &&
    (!status || mission.status === status),
  ).sort((first, second) => first.date.localeCompare(second.date) ||
    (first.time ?? '').localeCompare(second.time ?? ''));
  const page = missions.slice(offset, offset + limit);
  return toolResult(JSON.stringify({
    source,
    missions: page,
    total: missions.length,
    nextOffset: offset + page.length < missions.length ? offset + page.length : null,
  }));
}

const addTool = {
  name: 'add_mission',
  description: 'Add one schedule or task to Mission. The Mission app must be open on this PC: it adds the schedule to what it is showing (the signed-in account, which then syncs, or the guest data when signed out). Use the calendar date the person means, a 24-hour HH:MM time if they gave one, and endDate for a schedule spanning several days. project must be an existing Mission project name; list_missions shows project names. The person can edit or delete the schedule in Mission afterwards.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 80 },
      date: { type: 'string', format: 'date', description: 'Calendar date, YYYY-MM-DD' },
      endDate: { type: 'string', format: 'date', description: 'Last date for a multi-day schedule, inclusive' },
      time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Start time, 24-hour HH:MM' },
      project: { type: 'string', maxLength: 80, description: 'Existing Mission project name' },
      description: { type: 'string', maxLength: 1000 },
    },
    required: ['title', 'date'],
    additionalProperties: false,
  },
};

async function addMission(args) {
  const { title, date, endDate, time, project, description } = args;
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 80 ||
      !isDate(date) || (endDate !== undefined && (!isDate(endDate) || endDate < date)) ||
      (time !== undefined && (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) ||
      (project !== undefined && (typeof project !== 'string' || project.length > 80)) ||
      (description !== undefined && (typeof description !== 'string' || description.length > 1000))) {
    return toolResult('Use a title of 1–80 characters, a YYYY-MM-DD date in 2020–2100, an endDate on or after it, an HH:MM time, a project name, and a description of at most 1000 characters.', true);
  }

  const unreachable = 'Mission is not reachable. Open the Mission app on this Windows PC and try again. Nothing was added.';
  let locator;
  try {
    locator = await bridgeLocator();
  } catch {
    return toolResult(unreachable, true);
  }
  let response;
  try {
    response = await fetch(locator.url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + locator.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title.trim(), date, endDate, time, project, description }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    // A refused connection means Mission is closed (a stale locator). Any
    // other failure may come after Mission saved it, so do not invite a retry.
    if (error?.cause?.code === 'ECONNREFUSED') return toolResult(unreachable, true);
    return toolResult('Mission did not answer in time. It may have added the schedule: check with list_missions before adding it again.', true);
  }
  if (response.status === 409) {
    return toolResult('Mission is still loading or signing in or out. Wait a moment and try again. Nothing was added.', true);
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    // Only the outcomes below carry a body.
  }
  if (response.status === 201 && body?.result === 'added') {
    return toolResult(JSON.stringify({
      added: { title: title.trim(), date, through: endDate ?? date, time: time ?? null, project: body.project ?? null },
      source: body.source,
    }));
  }
  if (body?.result === 'unknownProject') {
    return toolResult(JSON.stringify({
      error: 'No single Mission project has that name. Nothing was added. Ask which project to use, or add it without one.',
      projects: Array.isArray(body.projects) ? body.projects : [],
    }), true);
  }
  if (body?.result === 'invalid') {
    return toolResult('Mission refused the schedule: check the title length, the date (2020–2100), the time and the end date. Nothing was added.', true);
  }
  if (response.status === 403) {
    return toolResult('This Mission version cannot add schedules from Claude yet. Update Mission. Nothing was added.', true);
  }
  return toolResult('Mission could not add the schedule. Nothing was added.', true);
}

const tools = [queryTool, addTool];
const handlers = { [queryTool.name]: listMissions, [addTool.name]: addMission };

function toolResult(text, isError = false) {
  return { content: [{ type: 'text', text }], isError };
}

const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

async function respond(request) {
  const { id, method, params } = request;
  const reply = { jsonrpc: '2.0', id };
  switch (method) {
    case 'initialize':
      return { ...reply, result: {
        protocolVersion: supportedVersions.includes(params?.protocolVersion)
          ? params.protocolVersion : supportedVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'mission', version: '1.2.0' },
      } };
    case 'ping':
      return { ...reply, result: {} };
    case 'tools/list':
      return { ...reply, result: { tools } };
    case 'tools/call': {
      const tool = tools.find(candidate => candidate.name === params?.name);
      const args = params?.arguments ?? {};
      if (tool && typeof args === 'object' && !Array.isArray(args) &&
          Object.keys(args).every(key => Object.hasOwn(tool.inputSchema.properties, key))) {
        return { ...reply, result: await handlers[tool.name](args) };
      }
    }
      return { ...reply, error: { code: -32602, message: 'Invalid tool or arguments' } };
    default:
      return { ...reply, error: { code: -32601, message: 'Method not found' } };
  }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' },
    }) + '\n');
    continue;
  }
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
      ('id' in request && typeof request.id !== 'string' && !Number.isInteger(request.id))) {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' },
    }) + '\n');
    continue;
  }
  if (!Object.hasOwn(request, 'id')) continue;
  const response = await respond(request);
  process.stdout.write(JSON.stringify(response) + '\n');
}
