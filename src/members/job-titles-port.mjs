// Parent side of the members job-title methods (job-titles.md). The integration facade mounts createJobTitlesPort(invoke)
// as `jobTitles`, and members-owner-authorization maps the routes below with jobTitleOwnerMethod; both are integration seams.
// notify: the integration's change emitter (the one /api/events listens to); each master, request or title change tells clients with topic 'job-titles'.
// Profile changes (jobTitleId) keep the existing 'bots' topic. A failed notice never undoes the change.
export function createJobTitlesPort(invoke, notify = null) {
  const changed = result => { try { notify?.({ all: false, topics: ['job-titles'], botIds: [], roomIds: [] }) } catch {} return result }
  return {
    read: context => invoke('jobTitles.read', {}, context),
    request: async (input, context) => changed(await invoke('jobTitles.request', input, context)),
    requests: async (state, context) => (await invoke('jobTitles.requests', state ? { state } : {}, context)).requests,
    decide: async (ids, decision, context) => changed((await invoke('jobTitles.decide', { ids, decision }, context)).results),
    edit: async (changes, baseVersion, context) => changed(await invoke('jobTitles.edit', { changes, ...(baseVersion === undefined ? {} : { baseVersion }) }, context)),
  }
}

// The members method an Owner HTTP route may run with ownerWrite; null for every other route.
export function jobTitleOwnerMethod(method, pathname) {
  if (pathname === '/api/job-titles') return method === 'GET' ? 'jobTitles.read' : method === 'POST' ? 'jobTitles.edit' : null
  if (/^\/api\/job-titles\/[a-z0-9][a-z0-9-]{0,31}$/u.test(pathname)) return ['PUT', 'DELETE'].includes(method) ? 'jobTitles.edit' : null
  if (/^\/api\/bots\/[a-z0-9][a-z0-9-]{0,63}\/job-title$/u.test(pathname)) return method === 'PUT' ? 'jobTitles.edit' : null
  if (pathname === '/api/job-title-requests') return method === 'GET' ? 'jobTitles.requests' : null
  if (pathname === '/api/job-title-requests/decision' || /^\/api\/job-title-requests\/[^/]+\/(approve|reject)$/u.test(pathname)) return method === 'POST' ? 'jobTitles.decide' : null
  return null
}
