// services/github-service.js — GitHub API: repo creation + file upload via tree API
// Uses real GitHub REST API v3. No simulation.

const GITHUB_API = 'https://api.github.com';

async function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

/**
 * Validate a GitHub Personal Access Token.
 * @returns {{ username: string, name: string }}
 */
export async function validateGithubToken(token) {
  const res = await fetch(`${GITHUB_API}/user`, { headers: await ghHeaders(token) });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error('Token is invalid or expired. Generate a new one at github.com/settings/tokens');
    }
    throw new Error(`GitHub API returned ${res.status}`);
  }
  const user = await res.json();
  if (!user.login) throw new Error('Unexpected GitHub API response');
  return { username: user.login, name: user.name || user.login };
}

/**
 * Get an existing repo or create a new one.
 * @param {Object} [opts] - { description, private, auto_init } overrides
 * @returns {Object} GitHub repo object
 */
export async function getOrCreateRepo(token, repoName, username, onLog, opts = {}) {
  const headers = await ghHeaders(token);

  // Check if repo exists
  onLog(`🔍 Checking repo ${username}/${repoName}...`);
  const check = await fetch(`${GITHUB_API}/repos/${username}/${repoName}`, { headers });

  if (check.ok) {
    const repo = await check.json();
    onLog(`✓ Repo exists: ${repo.html_url}`);
    return repo;
  }

  if (check.status !== 404) {
    const err = await check.json().catch(() => ({}));
    if (check.status === 403) {
      throw new Error(`Permission denied checking repo. Token needs 'repo' scope. (${check.status})`);
    }
    throw new Error(`Failed to check repo: ${err.message || check.status}`);
  }

  // Create new repo
  onLog(`📁 Creating repo ${repoName}...`);
  const create = await fetch(`${GITHUB_API}/user/repos`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: repoName,
      auto_init: opts.auto_init !== undefined ? opts.auto_init : false,
      private: opts.private || false,
      description: opts.description || 'Deployed via Gold_Crew',
    }),
  });

  if (!create.ok) {
    const err = await create.json().catch(() => ({}));
    if (create.status === 422) {
      throw new Error(`Repo "${repoName}" already exists but you don't have access, or the name is invalid.`);
    }
    if (create.status === 403) {
      throw new Error('Permission denied creating repo. Token needs "repo" scope (Classic) or "Administration" permission (Fine-grained).');
    }
    throw new Error(`Failed to create repo: ${err.message || create.status}`);
  }

  const repo = await create.json();
  onLog(`✓ Repo created: ${repo.html_url}`);
  return repo;
}

/**
 * Upload files to a GitHub repo using the Git data API (blobs → tree → commit → ref).
 * This creates a single atomic commit with all files.
 */
export async function uploadFiles(token, owner, repo, files, branch, onLog) {
  const headers = await ghHeaders(token);

  // ── Step 1: Create blobs for all files (batched) ──
  onLog(`⬆️ Uploading ${files.length} files...`);
  const blobs = [];
  const BATCH = 30; // Process 30 files at a time

  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(async (file) => {
      let content, encoding;
      // Prepare raw bytes for SHA computation (needed for 409 fallback)
      const encoder = new TextEncoder();
      const rawBytes = file.text !== null
        ? encoder.encode(file.text)
        : file.content; // already Uint8Array
      if (file.text !== null) {
        content = file.text;
        encoding = 'utf-8';
      } else {
        content = uint8ToBase64(file.content);
        encoding = 'base64';
      }

      const bRes = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/git/blobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ content, encoding }),
      });

      if (!bRes.ok) {
        // 409 Conflict = blob with identical content already exists
        // Compute the git blob SHA deterministically and reuse it
        if (bRes.status === 409) {
          const sha = await computeGitBlobSha(rawBytes);
          return { path: file.path, sha, mode: '100644', type: 'blob' };
        }
        if (bRes.status === 403) {
          throw new Error(`Permission denied creating blob for "${file.path}". Check token scopes.`);
        }
        if (bRes.status === 422) {
          throw new Error(`Invalid file content for "${file.path}" (may be too large or malformed).`);
        }
        throw new Error(`Blob creation failed for "${file.path}": HTTP ${bRes.status}`);
      }

      const blob = await bRes.json();
      return { path: file.path, sha: blob.sha, mode: '100644', type: 'blob' };
    }));

    blobs.push(...results);

    // Check rate limit
    if (i + BATCH < files.length && i > 0 && i % 100 === 0) {
      const rateRes = await fetch(`${GITHUB_API}/rate_limit`, { headers });
      if (rateRes.ok) {
        const rate = await rateRes.json();
        const remaining = rate.resources?.core?.remaining || 0;
        if (remaining < 50) {
          const resetTime = new Date(rate.resources.core.reset * 1000);
          onLog(`⚠️ GitHub rate limit low (${remaining} remaining). Resets at ${resetTime.toLocaleTimeString()}`);
          if (remaining < 10) {
            const waitMs = Math.max(0, rate.resources.core.reset * 1000 - Date.now() + 1000);
            if (waitMs > 0 && waitMs < 300000) {
              onLog(`⏳ Waiting ${Math.ceil(waitMs / 1000)}s for rate limit reset...`);
              await sleep(waitMs);
            }
          }
        }
      }
    }
  }
  onLog(`✓ ${blobs.length} blobs created`);

  // De-duplicate by path (keep first occurrence) — prevents tree errors
  const seen = new Set();
  const deduped = [];
  for (const b of blobs) {
    if (!seen.has(b.path)) {
      seen.add(b.path);
      deduped.push(b);
    }
  }

  // ── Step 2: Get base tree SHA (if repo has content) ──
  let baseTreeSha = null;
  try {
    const refRes = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/git/refs/heads/${branch}`, { headers });
    if (refRes.ok) {
      const ref = await refRes.json();
      if (ref.object?.sha) {
        const commitRes = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/git/commits/${ref.object.sha}`, { headers });
        if (commitRes.ok) {
          const commit = await commitRes.json();
          baseTreeSha = commit.tree?.sha || null;
        }
      }
    }
  } catch {
    // No existing branch — first commit, that's fine
  }

  // ── Step 3: Create tree ──
  onLog('🌳 Creating git tree...');
  const treeBody = { tree: deduped };
  if (baseTreeSha) treeBody.base_tree = baseTreeSha;

  const treeRes = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/git/trees`, {
    method: 'POST',
    headers,
    body: JSON.stringify(treeBody),
  });

  if (!treeRes.ok) {
    const err = await treeRes.json().catch(() => ({}));
    throw new Error(`Tree creation failed: ${err.message || treeRes.status}`);
  }
  const tree = await treeRes.json();
  if (!tree.sha) throw new Error('GitHub did not return a tree SHA');

  // ── Step 4: Create commit ──
  onLog('📝 Creating commit...');
  const commitBody = {
    message: `Deploy ${repo} via Gold_Crew`,
    tree: tree.sha,
  };

  // Get parent commit SHA for non-initial commits
  let parentSha = null;
  if (baseTreeSha) {
    try {
      const refRes = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/git/refs/heads/${branch}`, { headers });
      if (refRes.ok) {
        const ref = await refRes.json();
        if (ref.object?.sha) {
          commitBody.parents = [ref.object.sha];
          parentSha = ref.object.sha;
        }
      }
    } catch {}
  }

  const commitRes = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    headers,
    body: JSON.stringify(commitBody),
  });

  if (!commitRes.ok) {
    const err = await commitRes.json().catch(() => ({}));
    throw new Error(`Commit creation failed: ${err.message || commitRes.status}`);
  }
  const commit = await commitRes.json();
  if (!commit.sha) throw new Error('GitHub did not return a commit SHA');

  // ── Step 5: Update or create ref ──
  onLog('🔗 Updating branch ref...');
  const refUrl = `${GITHUB_API}/repos/${owner}/${repo}/git/refs/heads/${branch}`;

  if (parentSha) {
    // Update existing ref
    const patchRes = await fetch(refUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ sha: commit.sha, force: true }),
    });
    if (!patchRes.ok) {
      // Fallback: try creating the ref
      await fetch(`${GITHUB_API}/repos/${owner}/${repo}/git/refs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }),
      });
    }
  } else {
    // Create new ref (first commit)
    const createRes = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/git/refs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }),
    });

    if (!createRes.ok) {
      // Fallback: try updating
      await fetch(refUrl, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ sha: commit.sha, force: true }),
      });
    }
  }

  onLog(`✅ Code pushed to ${owner}/${repo}@${branch} (${commit.sha.substring(0, 7)})`);
  return { sha: commit.sha, url: `${owner}/${repo}` };
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 32768;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Compute git blob SHA1 deterministically: SHA1("blob <size>\0<content>")
 * Uses SubtleCrypto for SHA-1.
 */
async function computeGitBlobSha(bytes) {
  const encoder = new TextEncoder();
  const header = encoder.encode(`blob ${bytes.length}\0`);
  const full = new Uint8Array(header.length + bytes.length);
  full.set(header);
  full.set(bytes, header.length);
  const hash = await crypto.subtle.digest('SHA-1', full);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ══════════════════════════════════════════════════════════
//  GitHub Control Panel API — Full repo management
// ══════════════════════════════════════════════════════════

/**
 * Get authenticated user profile.
 */
export async function getUserProfile(token) {
  const res = await fetch(`${GITHUB_API}/user`, { headers: await ghHeaders(token) });
  if (!res.ok) throw new Error(`Failed to fetch profile: ${res.status}`);
  return await res.json();
}

/**
 * List repos for the authenticated user with pagination + sort.
 * @param {string} token
 * @param {Object} opts - { page, perPage, sort, direction, type }
 * @returns {{ repos: Array, totalEstimate: number }}
 */
export async function listRepos(token, opts = {}) {
  const { page = 1, perPage = 30, sort = 'updated', direction = 'desc', type = 'all' } = opts;
  const params = new URLSearchParams({ page, per_page: perPage, sort, direction, type });
  const res = await fetch(`${GITHUB_API}/user/repos?${params}`, { headers: await ghHeaders(token) });
  if (!res.ok) {
    if (res.status === 401) throw new Error('Token expired or invalid');
    throw new Error(`Failed to list repos: ${res.status}`);
  }
  const repos = await res.json();
  // GitHub returns total count in Link header
  const linkHeader = res.headers.get('Link') || '';
  const lastMatch = linkHeader.match(/page=(\d+)>;\s*rel="last"/);
  const totalEstimate = lastMatch ? parseInt(lastMatch[1]) * perPage : repos.length;
  return { repos, totalEstimate };
}

/**
 * Search repositories by query string.
 */
export async function searchRepos(token, query, page = 1) {
  const params = new URLSearchParams({ q: query, page, per_page: 30 });
  const res = await fetch(`${GITHUB_API}/search/repositories?${params}`, { headers: await ghHeaders(token) });
  if (!res.ok) throw new Error(`Search failed: ${res.status}`);
  return await res.json();
}

/**
 * Get detailed info about a single repo.
 */
export async function getRepo(token, owner, repo) {
  const res = await fetch(`${GITHUB_API}/repos/${owner}/${repo}`, { headers: await ghHeaders(token) });
  if (!res.ok) {
    if (res.status === 404) throw new Error(`Repository ${owner}/${repo} not found`);
    throw new Error(`Failed to get repo: ${res.status}`);
  }
  return await res.json();
}

/**
 * List branches for a repo.
 */
export async function listBranches(token, owner, repo) {
  const res = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/branches?per_page=100`, { headers: await ghHeaders(token) });
  if (!res.ok) throw new Error(`Failed to list branches: ${res.status}`);
  return await res.json();
}

/**
 * List commits for a repo (paginated).
 */
export async function listCommits(token, owner, repo, opts = {}) {
  const { page = 1, perPage = 20, sha = '' } = opts;
  const params = new URLSearchParams({ page, per_page: perPage });
  if (sha) params.set('sha', sha);
  const res = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/commits?${params}`, { headers: await ghHeaders(token) });
  if (!res.ok) throw new Error(`Failed to list commits: ${res.status}`);
  return await res.json();
}

/**
 * Get file/tree content at a given path in a repo.
 * Returns array of { name, path, type, sha, size } for directories,
 * or file content for files.
 */
export async function getContents(token, owner, repo, path = '', ref = '') {
  let url = `${GITHUB_API}/repos/${owner}/${repo}/contents/${path}`;
  if (ref) url += `?ref=${encodeURIComponent(ref)}`;
  const res = await fetch(url, { headers: await ghHeaders(token) });
  if (!res.ok) {
    if (res.status === 404) return [];
    throw new Error(`Failed to get contents: ${res.status}`);
  }
  const data = await res.json();
  // Directory → array; File → single object
  if (Array.isArray(data)) return data;
  return [data];
}

/**
 * Get raw file content (decoded text).
 */
export async function getFileContent(token, owner, repo, path, ref = '') {
  let url = `${GITHUB_API}/repos/${owner}/${repo}/contents/${path}`;
  if (ref) url += `?ref=${encodeURIComponent(ref)}`;
  const res = await fetch(url, {
    headers: {
      ...(await ghHeaders(token)),
      Accept: 'application/vnd.github.raw+json',
    },
  });
  if (!res.ok) throw new Error(`Failed to fetch file: ${res.status}`);
  return await res.text();
}

/**
 * Create a new repository.
 */
export async function createNewRepo(token, name, opts = {}) {
  const body = {
    name,
    description: opts.description || '',
    private: opts.private || false,
    auto_init: opts.auto_init !== undefined ? opts.auto_init : true,
  };
  if (opts.gitignore_template) body.gitignore_template = opts.gitignore_template;
  if (opts.license_template) body.license_template = opts.license_template;

  const res = await fetch(`${GITHUB_API}/user/repos`, {
    method: 'POST',
    headers: await ghHeaders(token),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    if (res.status === 422) throw new Error(`Repo "${name}" already exists or invalid name`);
    throw new Error(err.message || `Failed to create repo: ${res.status}`);
  }
  return await res.json();
}

/**
 * Delete a repository. REQUIRES: token with delete_repo scope.
 */
export async function deleteRepo(token, owner, repo) {
  const res = await fetch(`${GITHUB_API}/repos/${owner}/${repo}`, {
    method: 'DELETE',
    headers: await ghHeaders(token),
  });
  if (!res.ok) {
    if (res.status === 403) throw new Error('Token needs "delete_repo" scope to delete repositories');
    throw new Error(`Failed to delete repo: ${res.status}`);
  }
  return true;
}

/**
 * Create or update a file in a repo.
 */
export async function upsertFile(token, owner, repo, path, content, message, sha = '', branch = '') {
  const body = {
    message,
    content: btoa(unescape(encodeURIComponent(content))),
  };
  if (sha) body.sha = sha;
  if (branch) body.branch = branch;

  const res = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/contents/${path}`, {
    method: 'PUT',
    headers: await ghHeaders(token),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || `Failed to save file: ${res.status}`);
  }
  return await res.json();
}

/**
 * Delete a file from a repo.
 */
export async function removeFile(token, owner, repo, path, message, sha, branch = '') {
  const body = { message, sha };
  if (branch) body.branch = branch;

  const res = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/contents/${path}`, {
    method: 'DELETE',
    headers: await ghHeaders(token),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || `Failed to delete file: ${res.status}`);
  }
  return await res.json();
}

/**
 * Get rate limit info.
 */
export async function getRateLimit(token) {
  const res = await fetch(`${GITHUB_API}/rate_limit`, { headers: await ghHeaders(token) });
  if (!res.ok) throw new Error(`Failed to check rate limit: ${res.status}`);
  return await res.json();
}

/**
 * List languages used in a repo.
 */
export async function listLanguages(token, owner, repo) {
  const res = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/languages`, { headers: await ghHeaders(token) });
  if (!res.ok) return {};
  return await res.json();
}

/**
 * List releases for a repo.
 */
export async function listReleases(token, owner, repo, perPage = 10) {
  const res = await fetch(`${GITHUB_API}/repos/${owner}/${repo}/releases?per_page=${perPage}`, { headers: await ghHeaders(token) });
  if (!res.ok) return [];
  return await res.json();
}
