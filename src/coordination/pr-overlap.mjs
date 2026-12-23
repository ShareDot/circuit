import { pathClaim } from './state.mjs';
import { isSharedPath } from './shared-paths.mjs';

const GITHUB_PR_FILES_CAP = 3000;

async function paginate(api, path, maxPages = Infinity) {
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const batch = await api('GET', `${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

export const listOpenPrs = (api) => paginate(api, 'pulls?state=open');
export const listPrFiles = (api, number) => paginate(api, `pulls/${number}/files`, 30);

function conflictKey(p) {
  return p.replace(/\/+$/, '').normalize('NFD').toUpperCase().toLowerCase().toUpperCase().normalize('NFC')
    .replace(/^(?:CLAUDE|GEMINI)\.MD(?=\/|$)/, 'AGENTS.MD');
}

function prPathOverlaps(targetKey, filePath) {
  if (typeof filePath !== 'string' || !filePath || /[\x00-\x1f\x7f]/.test(filePath)) return false;
  const candidate = conflictKey(filePath);
  return targetKey === candidate || candidate.startsWith(`${targetKey}/`) || targetKey.startsWith(`${candidate}/`);
}

// A change that only adds lines to a shared path is no overlap (#4351). A deletion, an edit or a rename still is.
function appendsToSharedPath(file) {
  return isSharedPath(file.filename) && file.status === 'modified' && file.deletions === 0 && file.previous_filename === undefined;
}

function isSameRepo(pr) {
  const headRepo = pr.head?.repo;
  const baseRepo = pr.base?.repo;
  if (headRepo !== undefined || baseRepo !== undefined) {
    if (!headRepo || !baseRepo) return false;
    if (Number.isSafeInteger(headRepo.id) && Number.isSafeInteger(baseRepo.id)) return headRepo.id === baseRepo.id;
    if (headRepo.full_name && baseRepo.full_name) {
      return String(headRepo.full_name).toLowerCase() === String(baseRepo.full_name).toLowerCase();
    }
    return false;
  }
  const headOwner = typeof pr.head?.label === 'string' && pr.head.label.includes(':') ? pr.head.label.split(':')[0].toLowerCase() : null;
  const baseOwner = typeof pr.base?.label === 'string' && pr.base.label.includes(':') ? pr.base.label.split(':')[0].toLowerCase() : null;
  if (headOwner && baseOwner) return headOwner === baseOwner;
  return true;
}

async function ensureCompleteFiles(api, pr, files) {
  let total = pr.changed_files;
  if (!Number.isSafeInteger(total) && files.length >= GITHUB_PR_FILES_CAP) {
    const detail = await api('GET', `pulls/${pr.number}`);
    total = detail?.changed_files;
  }
  if (Number.isSafeInteger(total) && files.length < total) {
    throw new Error(`open PR #${pr.number} file list truncated (${files.length} of ${total} files); cannot verify overlap`);
  }
  if (files.length >= GITHUB_PR_FILES_CAP && !Number.isSafeInteger(total)) {
    throw new Error(`open PR #${pr.number} reached GitHub's ${GITHUB_PR_FILES_CAP}-file listing limit and total changed_files is unknown; cannot verify overlap`);
  }
}

export async function findOpenPrOverlaps(api, paths, { excludeBranch } = {}) {
  const targets = [...new Set((paths ?? []).map(pathClaim))].map(conflictKey);
  if (!targets.length) return [];
  const prs = await listOpenPrs(api);
  const hits = [];
  for (const pr of prs) {
    const branch = pr.head?.ref ?? '';
    if (excludeBranch && branch === excludeBranch && isSameRepo(pr)) continue;
    const files = await listPrFiles(api, pr.number);
    await ensureCompleteFiles(api, pr, files);
    const matched = new Set();
    for (const file of files) {
      if (appendsToSharedPath(file)) continue;
      for (const candidate of [file.filename, file.previous_filename]) {
        if (targets.some((targetKey) => prPathOverlaps(targetKey, candidate))) matched.add(candidate);
      }
    }
    if (matched.size) {
      hits.push({
        number: pr.number,
        title: pr.title ?? '',
        branch,
        url: pr.html_url ?? '',
        draft: Boolean(pr.draft),
        paths: [...matched],
      });
    }
  }
  return hits;
}
