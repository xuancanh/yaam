import { gitStatus, listDir } from '../../core/native'
import { detectRepoDirsVia } from '../../shared/git-repos'

/** Keep every directory read inside the authorized session folder, including
 * intermediate lists when looking for repositories under a container. */
export async function phoneGitStatus(cwd: string, scope: string, requested?: string) {
  const result = await gitStatus(cwd).catch(error => {
    if (!/not a git repository/i.test(String(error))) throw error
  })
  if (result) {
    if (requested && requested !== result.root) throw new Error('Review repository changed.')
    return { status: result, cwd, repositories: undefined, prefix: '' }
  }
  const repositories = await detectRepoDirsVia({ gitStatus, listDir: path => listDir(path, scope) }, cwd)
  const repo = requested ?? repositories[0]
  if (!repo || !repositories.includes(repo)) throw new Error('No matching repository in this session folder.')
  await listDir(repo, scope)
  const status = await gitStatus(repo)
  if (status.root !== repo) throw new Error('Repository changed. Refresh Changes.')
  return { status, cwd: repo, repositories, prefix: repo.slice(cwd.replace(/\/+$/, '').length + 1) + '/' }
}

export function checkedGitFile(files: { path: string; index: string; work: string }[], path: string, staged: boolean) {
  const file = files.find(f => f.path === path)
  return file && typeof staged === 'boolean' && (staged ? ![' ', '?'].includes(file.index) : file.work !== ' ')
}
