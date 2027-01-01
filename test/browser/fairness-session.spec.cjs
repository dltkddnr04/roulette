const { test, expect } = require('@playwright/test');

async function enableConstrainedFairness(page) {
  await page.goto('/');
  await page.waitForFunction(() => window.roulette?.isReady);
  const toggle = page.locator('.btn-toggle-settings');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  const names = page.locator('#in_names');
  await names.fill('Alpha,Beta,Gamma');
  await names.blur();
  await page.locator('#settings-tabs-tab-fairness').click();
  await page.locator('#chkFairness').click();
  await expect(page.locator('#chkFairness')).toBeChecked();
  await page.locator('#sltFairnessMode').selectOption('complete');
  await page.evaluate(async () => {
    const game = window.roulette;
    const state = await game.getFairnessState();
    const participant = state.participants.find((entry) => entry.displayName === 'Alpha');
    if (!participant) throw new Error('Alpha is missing from the fairness roster');
    await game.setFairnessParticipantExcluded(participant.id, true);
  });
}

async function readReservations(page) {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open('marble-roulette-fairness-v1');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('reservations')) {
            db.close();
            resolve([]);
            return;
          }
          const transaction = db.transaction('reservations', 'readonly');
          const read = transaction.objectStore('reservations').getAll();
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
          transaction.oncomplete = () => db.close();
          transaction.onabort = () => {
            db.close();
            reject(transaction.error);
          };
        };
      })
  );
}

function constrainedReady(records) {
  return records.find((record) => {
    if (record.state !== 'ready') return false;
    const key = JSON.parse(record.key);
    return key.members?.some((member) => member.displayName === 'Alpha' && member.excluded);
  });
}

test('a real fairness worker matches serial replay for both physics rules and all winning ranks', async ({ page }) => {
  // Observe the production worker's setup. The worker used for the comparison
  // runs the same real bundle with an explicitly chosen seed.
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.__nativeFairWorker = NativeWorker;
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        this.fairnessUrl = String(url);
        this.fairnessOptions = options;
      }
      postMessage(message, ...rest) {
        if (message.type === 'configurePlan') {
          window.__fairWorkerSetup = {
            url: this.fairnessUrl,
            options: this.fairnessOptions,
            request: message.requestWithoutSeed,
          };
        }
        return super.postMessage(message, ...rest);
      }
    };
  });
  await enableConstrainedFairness(page);
  await page.waitForFunction(() => !!window.__fairWorkerSetup, undefined, { timeout: 45000 });
  const result = await page.evaluate(async () => {
    const { url, options, request } = window.__fairWorkerSetup;
    const worker = new window.__nativeFairWorker(url, options);
    const wait = (type) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error(`Worker response timed out: ${type}`)), 45000);
        const finish = (error, data) => {
          clearTimeout(timer);
          worker.removeEventListener('message', onMessage);
          worker.removeEventListener('error', onError);
          if (error) reject(error);
          else resolve(data);
        };
        const onMessage = ({ data }) => {
          if (data.type === 'initError' || data.type === 'fatal' || data.type === 'simulationError') {
            finish(new Error(data.message));
          } else if (data.type === type) finish(null, data);
        };
        const onError = () => finish(new Error('Worker failed'));
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
      });
    try {
      await wait('ready');
      const game = window.roulette;
      const comparisons = [];
      for (const rulesetVersion of [1, 2]) {
        for (let rank = 0; rank < 3; rank++) {
          const seed = ['fairness-worker-acceptance-1', 0, '고정시드-3'][rank];
          const configured = wait('planReady');
          worker.postMessage({
            type: 'configurePlan',
            planId: 'acceptance',
            requestWithoutSeed: { ...request, rulesetVersion, targetRank: rank },
          });
          await configured;
          const running = wait('result');
          worker.postMessage({
            type: 'run',
            jobId: `${rulesetVersion}-${rank}`,
            planId: 'acceptance',
            seed,
            stepLimit: 30000,
          });
          const actual = (await running).finishedMarbleIds;
          const serial = await game.simulation.preview({
            version: 1,
            rulesetVersion,
            seed,
            mapIndex: game.getCurrentMap().index,
            participants: ['Alpha', 'Beta', 'Gamma'],
            winnerRange: { start: rank, end: rank },
            skillsEnabled: game.getSkillsEnabled(),
          });
          comparisons.push({ rank, actual, serial: serial.finished.map((entry) => entry.marbleId) });
        }
      }
      return comparisons;
    } finally {
      worker.terminate();
    }
  });
  expect(result).toHaveLength(6);
  for (const { rank, actual, serial } of result) {
    expect(actual).toHaveLength(rank + 1);
    expect(actual).toEqual(serial);
  }
});

test('a ready constrained reservation survives reload and is used by the next start', async ({ page }) => {
  await enableConstrainedFairness(page);
  let ready;
  await expect
    .poll(
      async () => {
        ready = constrainedReady(await readReservations(page));
        return ready?.reservationId;
      },
      { timeout: 45000 }
    )
    .toBeTruthy();
  await page.reload();
  await page.waitForFunction(() => window.roulette?.isReady && window.roulette.getCount() === 3);
  await expect
    .poll(async () => constrainedReady(await readReservations(page))?.reservationId, { timeout: 45000 })
    .toBe(ready.reservationId);
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => window.roulette.roundState === 'running', undefined, { timeout: 45000 });
  expect(await page.evaluate(() => window.roulette.getSeed())).toBe(ready.seed);
});

test('a peer leaves a live claim untouched and recovers exactly once when the owner tab disappears', async ({
  page,
  context,
}) => {
  await enableConstrainedFairness(page);
  await expect.poll(async () => !!constrainedReady(await readReservations(page)), { timeout: 45000 }).toBe(true);
  await page.evaluate(() => window.roulette.setSpeed(0.01));
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => window.roulette.roundState === 'running', undefined, { timeout: 45000 });
  const claim = (await readReservations(page)).find((record) => record.state === 'claimed');
  expect(claim).toBeTruthy();

  const peer = await context.newPage();
  await peer.goto('/');
  await peer.waitForFunction(() => window.roulette?.isReady);
  const outcome = () =>
    peer.evaluate(async (id) => {
      const data = await window.roulette.exportFairnessData();
      return data.events.filter((event) => event.drawId === id).map((event) => event.type);
    }, claim.drawId);
  expect(await outcome()).toEqual([]);
  expect(
    (await readReservations(peer)).some((r) => r.reservationId === claim.reservationId && r.state === 'claimed')
  ).toBe(true);
  await page.close();
  await expect.poll(outcome, { timeout: 15000 }).toEqual(['drawPrepared', 'drawCancelled']);
  expect((await readReservations(peer)).some((r) => r.reservationId === claim.reservationId)).toBe(false);
  await peer.reload();
  await peer.waitForFunction(() => window.roulette?.isReady);
  expect(await outcome()).toEqual(['drawPrepared', 'drawCancelled']);
  expect(
    await peer.evaluate(async () =>
      (await window.roulette.getFairnessState()).participants.every((p) => p.actualWins === 0)
    )
  ).toBe(true);
});

test('an open Fair panel coalesces history notifications and releases its reader when switching tabs', async ({
  page,
}) => {
  await page.goto('/');
  await page.waitForFunction(() => window.roulette?.isReady);
  const toggle = page.locator('.btn-toggle-settings');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  await page.locator('#settings-tabs-tab-fairness').click();
  await expect(page.locator('#chkFairness')).toBeEnabled();
  await page.evaluate(() => {
    const game = window.roulette;
    window.panelReads = 0;
    const read = game.getFairnessState.bind(game);
    game.getFairnessState = async (options) => {
      window.panelReads++;
      return read(options);
    };
    for (let i = 0; i < 100; i++) game.dispatchEvent(new Event('fairness'));
  });
  await expect.poll(() => page.evaluate(() => window.panelReads)).toBe(1);
  await page.locator('#settings-tabs-tab-general').click();
  await expect(page.locator('#chkFairness')).toHaveCount(0);
  await page.evaluate(async () => {
    for (let i = 0; i < 100; i++) window.roulette.dispatchEvent(new Event('fairness'));
    await new Promise(requestAnimationFrame);
  });
  expect(await page.evaluate(() => window.panelReads)).toBe(1);
  await page.locator('#settings-tabs-tab-fairness').click();
  await expect(page.locator('#chkFairness')).toBeEnabled();
  expect(await page.evaluate(() => window.panelReads)).toBe(2);
});

test('history-cache suspension preserves the game and final teardown closes the engine once', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => window.roulette?.isReady);
  const lifecycle = await page.evaluate(() => {
    const game = window.roulette;
    const count = game.getCount();
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    const suspended = game === window.roulette && game.getCount() === count && game.isReady;
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    const resumed = game === window.roulette && game.isReady;
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    return {
      suspended,
      resumed,
      closed: !window.roulette && !game.isReady,
      canvas: document.querySelectorAll('canvas').length,
    };
  });
  expect(lifecycle).toEqual({ suspended: true, resumed: true, closed: true, canvas: 0 });
});
test('resetting from the goal handler never voids an already completed Fair draw', async ({ page }) => {
  await enableConstrainedFairness(page);
  await expect.poll(async () => !!constrainedReady(await readReservations(page)), { timeout: 45000 }).toBe(true);
  await page.evaluate(() => {
    const game = window.roulette;
    game.setSpeed(8);
    game.addEventListener(
      'goal',
      (event) => {
        window.completedRace = event.detail.winners;
        game.reset();
      },
      { once: true }
    );
  });
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => window.completedRace?.length === 1, undefined, { timeout: 45000 });
  const result = await page.evaluate(async () => {
    const state = await window.roulette.getFairnessState();
    return {
      winners: window.completedRace,
      draws: state.recentDraws.map((d) => ({ status: d.status, names: d.winners.map((w) => w.entryDisplayName) })),
      wins: state.participants.reduce((sum, p) => sum + p.actualWins, 0),
    };
  });
  expect(result.winners[0]).not.toBe('Alpha');
  expect(result.draws).toEqual([{ status: 'confirmed', names: result.winners }]);
  expect(result.wins).toBe(1);
});

test('loss of a dispatched worker retries the same candidate on the main thread and keeps Fair enabled', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.__lostCandidates = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      postMessage(message, ...rest) {
        if (message.type === 'run' && message.planId !== undefined) {
          window.__lostCandidates.push({ seed: message.seed, index: message.attemptIndex });
          queueMicrotask(() =>
            this.dispatchEvent(
              new MessageEvent('message', {
                data: { type: 'fatal', jobId: message.jobId, message: 'simulated worker failure' },
              })
            )
          );
          return;
        }
        return super.postMessage(message, ...rest);
      }
    };
  });
  await enableConstrainedFairness(page);
  let ready;
  await expect
    .poll(
      async () => {
        ready = constrainedReady(await readReservations(page));
        return ready?.reservationId;
      },
      { timeout: 45000 }
    )
    .toBeTruthy();
  const replayed = await page.evaluate(async (seed) => {
    const game = window.roulette;
    const replay = async (value) => {
      const result = await game.simulation.preview({
        version: 1,
        rulesetVersion: 2,
        seed: value,
        mapIndex: game.getCurrentMap().index,
        participants: ['Alpha', 'Beta', 'Gamma'],
        winnerRange: { start: 0, end: 0 },
        skillsEnabled: game.getSkillsEnabled(),
      });
      return result.winners[0];
    };
    const candidates = window.__lostCandidates.toSorted((a, b) => a.index - b.index);
    return {
      retries: await Promise.all(candidates.map(async (entry) => ({ ...entry, winner: await replay(entry.seed) }))),
      enabled: (await game.getFairnessState()).enabled,
      selected: await replay(seed),
    };
  }, ready.seed);
  expect(replayed.enabled).toBe(true);
  expect(replayed.retries.length).toBeGreaterThan(0);
  expect(replayed.retries[0].index).toBe(0);
  const first = replayed.retries.find((candidate) => candidate.winner.name !== 'Alpha');
  if (first) expect(ready.seed).toBe(first.seed);
  expect(replayed.selected.name).not.toBe('Alpha');
  expect(ready.winnerMarbleIds).toEqual([replayed.selected.marbleId]);
});

test('an ordinary result survives the origin lock of a strict draw in another tab', async ({ page, context }) => {
  await page.goto('/');
  await page.waitForFunction(() => window.roulette?.isReady);
  const race = await page.evaluate(async () => {
    const game = window.roulette;
    game.setMarbles(['Alpha', 'Beta', 'Gamma']);
    game.setSpeed(8);
    return game.prepareRoundForSharedStart();
  });
  expect(race).toBeTruthy();
  const ledger = () => page.evaluate(async () => (await window.roulette.exportFairnessData()).events);
  const ordinary = async () =>
    (await ledger()).find((event) => event.type === 'drawPrepared' && !event.fairnessEnabledAtDraw);
  await expect.poll(ordinary).toBeTruthy();
  const { drawId } = await ordinary();

  const peer = await context.newPage();
  await enableConstrainedFairness(peer);
  await expect.poll(async () => !!constrainedReady(await readReservations(peer)), { timeout: 45000 }).toBe(true);
  const held = await peer.evaluate(() => window.roulette.prepareRoundForSharedStart());
  expect(held).toBeTruthy();
  expect((await readReservations(peer)).some((r) => r.state === 'claimed')).toBe(true);
  await page.bringToFront();
  const winners = await page.evaluate(
    (token) =>
      new Promise((resolve, reject) => {
        const game = window.roulette;
        game.addEventListener('goal', (event) => resolve(event.detail.winners), { once: true });
        if (!game.activatePreparedRound(token)) reject(new Error('ordinary start no longer current'));
      }),
    race.token
  );
  const status = async () => (await ledger()).filter((event) => event.drawId === drawId).map((event) => event.type);
  // Reads must still return while Web Locks is waiting. No terminal event can
  // commit until the other tab releases its claim.
  expect(await status()).toEqual(['drawPrepared']);
  expect(await peer.evaluate((token) => window.roulette.cancelPreparedRound(token), held.token)).toBe(true);
  await expect.poll(status).toEqual(['drawPrepared', 'drawConfirmed']);
  const result = (await ledger()).find((event) => event.type === 'drawConfirmed' && event.drawId === drawId);
  expect(result.winners.map((winner) => winner.entryDisplayName)).toEqual(winners);
  await page.reload();
  await page.waitForFunction(() => window.roulette?.isReady);
  expect(await status()).toEqual(['drawPrepared', 'drawConfirmed']);
});
