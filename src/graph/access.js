/**
 * access.js — Unified Graph Visibility & Per-User Access Policy
 *
 * Single source of truth for determining whether a graph is global or private
 * and whether a given speaker / authenticated user is allowed to access it.
 *
 * Pure module: does not read files or mutate registry state.
 */

'use strict';

const VALID_VISIBILITIES = new Set(['global', 'private']);
const ALWAYS_GLOBAL_ROLES = new Set(['general_kb', 'design_kb']);
const OPERATOR_ROLES = new Set(['creator', 'admin']);

function safeGraphUserPart(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function normalizeGraphVisibility(graph, registry = null) {
  if (!graph || typeof graph !== 'object') return 'private';
  const role = String(graph.role || '').trim().toLowerCase();
  const slug = String(graph.slug || '').trim();
  const generalSlug = registry?.getGeneralKnowledgeSlug?.();

  if (
    ALWAYS_GLOBAL_ROLES.has(role)
    || slug === 'spore-knowledge-base'
    || slug === 'persona-knowledge-base'
    || (generalSlug && slug === generalSlug)
  ) {
    return 'global';
  }

  const explicit = typeof graph.visibility === 'string'
    ? graph.visibility.trim().toLowerCase()
    : '';
  if (VALID_VISIBILITIES.has(explicit)) return explicit;

  const mainSlug = registry?.getMainSlug?.();
  if (role === 'main' || slug === 'default' || (mainSlug && slug === mainSlug)) {
    return 'global';
  }

  return 'private';
}

function isGraphGlobal(graph, registry = null) {
  return normalizeGraphVisibility(graph, registry) === 'global';
}

function graphAccessValues(value, out = []) {
  if (value === undefined || value === null || value === false) return out;
  if (Array.isArray(value)) {
    for (const item of value) graphAccessValues(item, out);
    return out;
  }
  if (value instanceof Set) {
    for (const item of value) graphAccessValues(item, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const key of ['username', 'user', 'userId', 'id', 'name', 'slug', 'key', 'identityKey', 'projectKey']) {
      if (value[key] !== undefined) graphAccessValues(value[key], out);
    }
    for (const [key, val] of Object.entries(value)) {
      if (val === true || val === 'read' || val === 'write' || val === 'admin') out.push(key);
      else if (Array.isArray(val) || (val && typeof val === 'object')) graphAccessValues(val, out);
    }
    return out;
  }
  const s = String(value).trim();
  if (!s) return out;
  out.push(s);
  if (s.includes(',')) {
    for (const part of s.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function graphAccessMatches(values, candidates) {
  const wanted = new Set((candidates || []).map(v => String(v || '').trim().toLowerCase()).filter(Boolean));
  if (!wanted.size) return false;
  for (const value of values || []) {
    const normalized = String(value || '').trim().toLowerCase();
    if (!normalized) continue;
    if (wanted.has(normalized) || normalized === '*' || normalized === 'all') return true;
  }
  return false;
}

function projectUserFromIdentityKey(identityKey) {
  const s = String(identityKey || '');
  if (!s.startsWith('cwd:')) return null;
  const parts = s.slice(4).split(':');
  if (parts.length < 3) return null;
  const looksLikeNewWindowsKey = /^[a-z]$/i.test(parts[1]) && /^[\\/]/.test(parts[2] || '');
  return looksLikeNewWindowsKey ? null : parts[0];
}

function webUserFromIdentityKey(identityKey) {
  const match = String(identityKey || '').match(/^web-user:(.+)$/i);
  return match ? match[1] : null;
}

function graphProjectCandidates(graph) {
  return [
    graph?.slug,
    graph?.identityKey,
    graph?.projectKey,
    graph?.projectSlug,
    graph?.owner,
    graph?.ownerUser,
    graph?.createdFor,
    graph?.webappUser,
    graph?.username,
    graph?.userId,
    graph?.lastUserId,
    graph?.lastUsername,
    graph?.name,
    graph?.projectName,
    graph?.projectRoot,
    graph?.root,
    graph?.remote,
    graph?.projectRemote,
  ].filter(v => v !== undefined && v !== null && String(v).trim());
}

function userRecordAllowsGraph(userRecord, graph) {
  if (!userRecord || !graph) return false;
  const candidates = graphProjectCandidates(graph);
  for (const key of ['allowedGraphs', 'graphAccess', 'graphs', 'projectGraphs', 'projectSlugs', 'projectKeys', 'projects', 'collaborations']) {
    const value = userRecord[key];
    if (!value) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const candidate of candidates) {
        const grant = value[candidate];
        if (grant === true || grant === 'read' || grant === 'write' || grant === 'admin') return true;
        if (grant && typeof grant === 'object' && grant.enabled !== false && grant.access !== 'none') return true;
      }
    }
    if (graphAccessMatches(graphAccessValues(value), candidates)) return true;
  }
  return false;
}

function graphMetadataAllowsUser(graph, username) {
  if (!graph || !username) return false;
  const userCandidates = [username, safeGraphUserPart(username)].filter(Boolean);
  const values = [];
  for (const key of [
    'owner', 'ownerUser', 'createdFor', 'webappUser', 'username', 'userId',
    'lastUserId', 'lastUsername',
    'allowedUsers', 'allowedWebUsers', 'collaborators', 'members', 'users', 'viewers',
  ]) {
    graphAccessValues(graph[key], values);
  }
  const identityUser = projectUserFromIdentityKey(graph.identityKey);
  if (identityUser) values.push(identityUser);
  const webIdentityUser = webUserFromIdentityKey(graph.identityKey);
  if (webIdentityUser) values.push(webIdentityUser);
  return graphAccessMatches(values, userCandidates);
}

function isSpeakerOperator(speaker = {}) {
  if (!speaker || typeof speaker !== 'object') return false;
  if (speaker.isOperator === true || speaker.creator === true) return true;
  const role = String(speaker.role || speaker.userRole || speaker.type || '').trim().toLowerCase();
  if (OPERATOR_ROLES.has(role)) return true;
  const recordRole = String(speaker.userRecord?.role || '').trim().toLowerCase();
  if (OPERATOR_ROLES.has(recordRole)) return true;
  return false;
}

function speakerUsernames(speaker = {}) {
  const out = [];
  const seen = new Set();
  const add = (val) => {
    const s = String(val || '').trim();
    if (!s) return;
    const key = s.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(s);
  };
  add(speaker?.username);
  add(speaker?.user);
  add(speaker?.userId);
  add(speaker?.userRecord?.username);
  return out;
}

function canUserAccessGraph(graph, speaker = {}, registry = null) {
  if (!graph) return false;
  if (isGraphGlobal(graph, registry)) return true;
  if (isSpeakerOperator(speaker)) return true;
  if (userRecordAllowsGraph(speaker?.userRecord, graph)) return true;
  const names = speakerUsernames(speaker);
  for (const name of names) {
    if (graphMetadataAllowsUser(graph, name)) return true;
  }
  return false;
}

module.exports = {
  VALID_VISIBILITIES,
  ALWAYS_GLOBAL_ROLES,
  safeGraphUserPart,
  normalizeGraphVisibility,
  isGraphGlobal,
  graphAccessValues,
  graphAccessMatches,
  projectUserFromIdentityKey,
  webUserFromIdentityKey,
  graphProjectCandidates,
  userRecordAllowsGraph,
  graphMetadataAllowsUser,
  isSpeakerOperator,
  canUserAccessGraph,
};
