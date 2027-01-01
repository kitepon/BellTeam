// Chooses the machine of pr-main.yml's unit-tests job and prints it as the step output `runs-on`: Fox, unless waiting for it costs more than a GitHub runner is slower.
const FOX = ['self-hosted', 'factory', 'fox-linux']
const JOB = 'Unit tests and resx parity'

// A Fox job takes about 375 s with all slots busy, a hosted one 544 s (run 53125585407, 2027-01-01): past about 170 s of waiting, hosted ends sooner.
// Nothing queued means Fox still has a free slot or an idle listener, whatever the number running is.
// shortcut: counts this workflow's jobs only, and an offline Fox gets the first job before a queue shows it; read the runners themselves if that hurts.
export const choose = ({ queued, running }) => queued && (queued + 1) * 375 / Math.max(running, 1) > 170 ? 'ubuntu-24.04' : FOX

export async function foxJobs(get) {
  const count = { queued: 0, running: 0 }
  for (const status of ['queued', 'in_progress']) {
    const { workflow_runs } = await get(`actions/workflows/pr-main.yml/runs?status=${status}&per_page=100`)
    for (const { id } of workflow_runs) {
      const { jobs } = await get(`actions/runs/${id}/jobs?per_page=100`)
      for (const job of jobs) {
        if (job.name !== JOB || !job.labels.includes('fox-linux')) continue
        if (job.status === 'queued') count.queued++
        else if (job.status === 'in_progress') count.running++
      }
    }
  }
  return count
}

if (process.argv[1] === import.meta.filename) {
  const count = await foxJobs(async path => {
    const response = await fetch(`${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}/${path}`, { headers: { authorization: `Bearer ${process.env.GH_TOKEN}` } })
    if (!response.ok) throw new Error(`GitHub ${response.status} for ${path}`)
    return response.json()
  })
  const runsOn = JSON.stringify(choose(count))
  console.error(`Fox unit-test jobs: ${count.running} running, ${count.queued} queued; runs-on ${runsOn}`)
  console.log(`runs-on=${runsOn}`)
}
