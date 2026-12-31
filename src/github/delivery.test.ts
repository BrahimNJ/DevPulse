import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GitHubClient } from './client.ts';
import { fetchDeliveryData } from './delivery.ts';

const NOW = new Date('2026-10-23T12:00:00Z');

interface Call {
  readonly query: string;
  readonly variables: Readonly<Record<string, unknown>>;
}

/** Answers each GraphQL request by the kind of query it is, and records it. */
function fakeFetch(answers: { sample: unknown; counts: unknown; issues?: unknown }): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const replay: typeof fetch = (_input, init) => {
    const body = JSON.parse(init?.body as string) as Call;
    calls.push(body);
    const answer = body.query.includes('hasIssuesEnabled')
      ? (answers.issues ?? ISSUES)
      : body.query.includes('releases')
        ? answers.sample
        : answers.counts;
    return Promise.resolve(Response.json(answer));
  };
  return { fetch: replay, calls };
}

const SAMPLE = {
  data: {
    repository: {
      pullRequests: {
        nodes: [
          {
            number: 7,
            title: 'Fix the parser',
            createdAt: '2026-10-20T00:00:00Z',
            mergedAt: '2026-10-21T00:00:00Z',
            additions: 12,
            deletions: 3,
            author: { login: 'alice', __typename: 'User' },
            reviews: { nodes: [{ createdAt: '2026-10-20T06:00:00Z', author: { login: 'bob' } }] },
          },
          {
            number: 8,
            title: 'Revert "Bump a dependency"',
            createdAt: '2026-10-21T00:00:00Z',
            mergedAt: '2026-10-21T01:00:00Z',
            additions: 2,
            deletions: 2,
            author: { login: 'dependabot', __typename: 'Bot' },
            reviews: { nodes: [] },
          },
          { number: 9, createdAt: '2026-10-21T00:00:00Z', mergedAt: null },
          {
            number: 3,
            title: 'Older than the window',
            createdAt: '2026-01-01T00:00:00Z',
            mergedAt: '2026-01-02T00:00:00Z',
            author: { login: 'carol', __typename: 'User' },
            reviews: { nodes: [] },
          },
        ],
      },
      releases: {
        nodes: [
          { tagName: 'v2.0.0', publishedAt: '2026-10-20T00:00:00Z', isPrerelease: false },
          { tagName: 'v2.1.0-draft', publishedAt: null, isPrerelease: false },
        ],
      },
    },
  },
};

const ISSUES = {
  data: {
    repository: {
      hasIssuesEnabled: true,
      issues: {
        nodes: [
          {
            number: 21,
            createdAt: '2026-10-22T00:00:00Z',
            author: { login: 'dana', __typename: 'User' },
            comments: {
              nodes: [
                {
                  createdAt: '2026-10-22T01:00:00Z',
                  author: { login: 'stale-bot', __typename: 'Bot' },
                },
                { createdAt: '2026-10-22T03:00:00Z', author: { login: 'bob', __typename: 'User' } },
              ],
            },
          },
          {
            number: 20,
            createdAt: '2026-10-21T00:00:00Z',
            author: null,
            comments: { nodes: [{ createdAt: '2026-10-21T02:00:00Z', author: null }] },
          },
          {
            number: 2,
            createdAt: '2026-01-01T00:00:00Z',
            author: { login: 'erin', __typename: 'User' },
            comments: { nodes: [] },
          },
        ],
      },
    },
  },
};

function counts(merged = 340, issuesOpened = 58): unknown {
  const data: Record<string, { issueCount: number }> = {
    merged: { issueCount: merged },
    abandoned: { issueCount: 41 },
    staleOpen: { issueCount: 6 },
    reverts: { issueCount: 3 },
    issuesOpened: { issueCount: issuesOpened },
    issuesUnanswered: { issueCount: 4 },
  };
  for (let week = 0; week < 12; week += 1) {
    data[`week${String(week)}`] = { issueCount: week };
  }
  return { data };
}

function client(fetchImpl: typeof fetch): GitHubClient {
  return new GitHubClient({ token: 'test-token', fetch: fetchImpl });
}

describe('fetchDeliveryData', () => {
  it('reads the merged sample, releases and counts of the last 90 days', async () => {
    const { fetch } = fakeFetch({ sample: SAMPLE, counts: counts() });

    const data = await fetchDeliveryData(client(fetch), 'acme', 'app', NOW);

    assert.equal(data.searchIndexed, true);
    assert.equal(data.mergedCount, 340);
    assert.deepEqual(
      data.sample.map((pullRequest) => [pullRequest.number, pullRequest.isBot]),
      [
        [7, false],
        [8, true],
      ],
    );
    assert.deepEqual(data.sample[0]?.reviews, [
      { author: 'bob', createdAt: new Date('2026-10-20T06:00:00Z') },
    ]);
    assert.deepEqual(data.releases, [
      { tag: 'v2.0.0', publishedAt: new Date('2026-10-20T00:00:00Z'), isPrerelease: false },
    ]);
    assert.equal(data.abandonedCount, 41);
    assert.equal(data.staleOpenCount, 6);
    assert.equal(data.revertCount, 3);
    // Oldest week first: week 11 ago down to the last seven days.
    assert.deepEqual(data.weeklyMerged, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  });

  it('searches by date windows, scoped to the repository', async () => {
    const { fetch, calls } = fakeFetch({ sample: SAMPLE, counts: counts() });

    await fetchDeliveryData(client(fetch), 'acme', 'app', NOW);

    const countQuery = calls.find((call) => !call.query.includes('releases'))?.query ?? '';
    assert.match(
      countQuery,
      /merged: search\(query: "repo:acme\/app is:pr is:merged merged:>=2026-07-25"/,
    );
    assert.match(
      countQuery,
      /week0: search\(query: "repo:acme\/app is:pr is:merged merged:2026-10-17\.\.2026-10-23"/,
    );
    assert.match(
      countQuery,
      /staleOpen: search\(query: "repo:acme\/app is:pr is:open updated:<2026-09-23"/,
    );
    assert.match(
      countQuery,
      /issuesUnanswered: search\(query: "repo:acme\/app is:issue is:open comments:0 created:>=2026-07-25"/,
    );
    assert.equal(calls.length, 3);
  });

  it('reads the issues opened in the window with their first comments', async () => {
    const { fetch } = fakeFetch({ sample: SAMPLE, counts: counts() });

    const data = await fetchDeliveryData(client(fetch), 'acme', 'app', NOW);

    assert.equal(data.issues.enabled, true);
    assert.equal(data.issues.openedCount, 58);
    assert.equal(data.issues.unansweredOpenCount, 4);
    assert.deepEqual(data.issues.sample, [
      {
        number: 21,
        createdAt: new Date('2026-10-22T00:00:00Z'),
        author: 'dana',
        isBot: false,
        comments: [
          { author: 'stale-bot', isBot: true, createdAt: new Date('2026-10-22T01:00:00Z') },
          { author: 'bob', isBot: false, createdAt: new Date('2026-10-22T03:00:00Z') },
        ],
      },
      {
        number: 20,
        createdAt: new Date('2026-10-21T00:00:00Z'),
        author: null,
        isBot: false,
        comments: [{ author: null, isBot: false, createdAt: new Date('2026-10-21T02:00:00Z') }],
      },
    ]);
  });

  it('says when a repository has issues turned off', async () => {
    const { fetch } = fakeFetch({
      sample: SAMPLE,
      counts: counts(),
      issues: { data: { repository: { hasIssuesEnabled: false, issues: { nodes: [] } } } },
    });

    const data = await fetchDeliveryData(client(fetch), 'acme', 'app', NOW);

    assert.equal(data.issues.enabled, false);
    assert.deepEqual(data.issues.sample, []);
  });

  it('leaves the issue counts unknown when search answers 0 despite opened issues', async () => {
    const noMerge = {
      data: { repository: { ...SAMPLE.data.repository, pullRequests: { nodes: [] } } },
    };
    const { fetch } = fakeFetch({ sample: noMerge, counts: counts(0, 0) });

    const data = await fetchDeliveryData(client(fetch), 'acme', 'tracker', NOW);

    assert.equal(data.issues.sample.length, 2);
    assert.equal(data.issues.openedCount, null);
    assert.equal(data.issues.unansweredOpenCount, null);
  });

  it('falls back on the sample for a repository that search does not index', async () => {
    const { fetch } = fakeFetch({ sample: SAMPLE, counts: counts(0) });

    const data = await fetchDeliveryData(client(fetch), 'facebook', 'react', NOW);

    assert.equal(data.searchIndexed, false);
    assert.equal(data.mergedCount, 2);
    assert.equal(data.revertCount, 1);
    assert.equal(data.abandonedCount, null);
    assert.equal(data.staleOpenCount, null);
    assert.deepEqual(data.weeklyMerged, []);
    assert.equal(data.issues.openedCount, null);
    assert.equal(data.issues.unansweredOpenCount, null);
    assert.equal(data.issues.sample.length, 2);
  });

  it('reports a missing repository as not found', async () => {
    const { fetch } = fakeFetch({
      sample: { data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'nope' }] },
      counts: { errors: [{ type: 'INVALID', message: 'cannot be searched' }] },
    });

    await assert.rejects(fetchDeliveryData(client(fetch), 'acme', 'missing', NOW), {
      name: 'GitHubError',
      message: 'Repository acme/missing was not found, or the token cannot access it.',
    });
  });
});
