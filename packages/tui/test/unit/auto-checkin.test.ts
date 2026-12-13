import { describe, expect, it, vi } from 'vitest';

import { SigninDayStatus, SigninPanelScene, type SigninPanel } from '@mavis/shared/daily-signin';

import {
  autoCheckinAnnouncement,
  runAutoDailyCheckin,
} from '../../src/checkin/auto-checkin.js';
import type { TuiDailyCheckinOutcome } from '../../src/checkin/application.js';

function panel(todayStatus = SigninDayStatus.Claimed): SigninPanel {
  return {
    scene: SigninPanelScene.Active,
    days: Array.from({ length: 7 }, (_, index) => ({
      day_no: index + 1,
      points: (index + 1) * 10,
      status: index === 1 ? todayStatus : SigninDayStatus.Upcoming,
      is_today: index === 1,
    })),
  };
}

function claimedOutcome(): TuiDailyCheckinOutcome {
  return {
    status: 'claimed',
    dayNo: 2,
    points: 20,
    expireAtMs: 1_800_000_000_000,
    panel: panel(),
  };
}

describe('runAutoDailyCheckin', () => {
  it('claims the reward once for a signed-in host', async () => {
    const run = vi.fn(async () => claimedOutcome());

    const decision = await runAutoDailyCheckin({
      enabled: true,
      hasManagedAccountLogin: vi.fn(async () => true),
      run,
    });

    expect(decision).toEqual({ kind: 'claimed', outcome: claimedOutcome() });
    expect(run).toHaveBeenCalledOnce();
  });

  it('does nothing when the user turned the check-in off', async () => {
    const run = vi.fn(async () => claimedOutcome());
    const hasManagedAccountLogin = vi.fn(async () => true);

    const decision = await runAutoDailyCheckin({
      enabled: false,
      hasManagedAccountLogin,
      run,
    });

    expect(decision).toEqual({ kind: 'skipped', reason: 'disabled' });
    expect(hasManagedAccountLogin).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('leaves a signed-out host alone instead of asking for a login', async () => {
    const run = vi.fn(async () => claimedOutcome());

    const decision = await runAutoDailyCheckin({
      enabled: true,
      hasManagedAccountLogin: vi.fn(async () => false),
      run,
    });

    expect(decision).toEqual({ kind: 'skipped', reason: 'signed-out' });
    expect(run).not.toHaveBeenCalled();
  });

  it('treats an unreadable account as signed out', async () => {
    const run = vi.fn(async () => claimedOutcome());

    const decision = await runAutoDailyCheckin({
      enabled: true,
      hasManagedAccountLogin: vi.fn(async () => {
        throw new Error('account unavailable');
      }),
      run,
    });

    expect(decision).toEqual({ kind: 'skipped', reason: 'signed-out' });
    expect(run).not.toHaveBeenCalled();
  });

  it('turns a failed claim into a skip so startup is never blocked', async () => {
    const decision = await runAutoDailyCheckin({
      enabled: true,
      hasManagedAccountLogin: vi.fn(async () => true),
      run: vi.fn(async () => {
        throw new Error('network unavailable');
      }),
    });

    expect(decision).toEqual({ kind: 'skipped', reason: 'failed' });
  });
});

describe('autoCheckinAnnouncement', () => {
  it('announces a claim that won points', () => {
    expect(autoCheckinAnnouncement({ kind: 'claimed', outcome: claimedOutcome() })).toContain(
      'Checked in: Cycle day 2, +20 Credits',
    );
  });

  it('says nothing about a claim that won nothing', () => {
    expect(
      autoCheckinAnnouncement({
        kind: 'claimed',
        outcome: { status: 'already-claimed', panel: panel() },
      }),
    ).toBeUndefined();
    expect(
      autoCheckinAnnouncement({
        kind: 'claimed',
        outcome: { status: 'unavailable', panel: panel() },
      }),
    ).toBeUndefined();
  });

  it('says nothing about a skipped check-in', () => {
    expect(autoCheckinAnnouncement({ kind: 'skipped', reason: 'disabled' })).toBeUndefined();
    expect(autoCheckinAnnouncement({ kind: 'skipped', reason: 'signed-out' })).toBeUndefined();
    expect(autoCheckinAnnouncement({ kind: 'skipped', reason: 'failed' })).toBeUndefined();
  });
});
