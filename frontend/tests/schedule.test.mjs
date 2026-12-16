import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractBypassedReasons,
  formatKstDepartureAt,
  formatKstDisplayLabel,
  resolveRestrictionTargetLabel,
  scheduleStatusMessage,
  summarizeScheduleStatus,
} from '../src/schedule.js';

test('formatKstDepartureAt omits empty values and formats KST input with +09:00 without TZ drift', () => {
  assert.equal(formatKstDepartureAt(''), undefined);
  assert.equal(formatKstDepartureAt('   '), undefined);
  assert.equal(formatKstDepartureAt(null), undefined);
  assert.equal(formatKstDepartureAt(undefined), undefined);

  assert.equal(formatKstDepartureAt('2026-12-18T22:00'), '2026-12-18T22:00:00+09:00');
  assert.equal(formatKstDepartureAt('2026-12-18T05:59:30'), '2026-12-18T05:59:30+09:00');
  assert.equal(formatKstDepartureAt('2026-12-18T06:00+09:00'), '2026-12-18T06:00:00+09:00');
  assert.equal(formatKstDepartureAt('2026-02-30T10:00'), undefined);
  assert.equal(formatKstDisplayLabel(''), '현재 시각');
  assert.equal(formatKstDisplayLabel('2026-12-18T22:00'), '12/18 22:00 (KST)');
});

test('summarizeScheduleStatus never assumes open for unknown, missing, or empty edges', () => {
  assert.equal(summarizeScheduleStatus([]), 'unknown');
  assert.equal(summarizeScheduleStatus(null), 'unknown');
  assert.equal(summarizeScheduleStatus([{ id: 'e1', schedule_status: 'unknown' }]), 'unknown');
  assert.equal(
    summarizeScheduleStatus([
      { id: 'e1', schedule_status: 'open' },
      { id: 'e2', schedule_status: 'unknown' },
    ]),
    'unknown',
  );
  assert.equal(summarizeScheduleStatus([{ id: 'e1' }]), 'unknown');
  assert.equal(
    summarizeScheduleStatus([
      { id: 'e1', schedule_status: 'open' },
      { id: 'e2', schedule_status: 'open' },
    ]),
    'open',
  );

  assert.equal(scheduleStatusMessage('unknown'), '운영시간 미확인');
  assert.equal(scheduleStatusMessage('open'), '선택한 시각 기준 운영 중');
});

test('resolveRestrictionTargetLabel uses Korean names when known and falls back to ID', () => {
  const names = {
    engineering1F4HallToEntrance: '제1공학관 4층 복도-출입구',
    socialEntranceF1: '사회과학관 1층 출입구',
  };
  assert.equal(
    resolveRestrictionTargetLabel({ target_type: 'edge', target_id: 'engineering1F4HallToEntrance' }, names),
    '제1공학관 4층 복도-출입구',
  );
  assert.equal(
    resolveRestrictionTargetLabel({ target_type: 'node', target_id: 'unknownNode' }, names),
    'unknownNode',
  );
});

test('extractBypassedReasons prefers top-level reasons for route and chat no_route', () => {
  const reasons = [{ target_type: 'edge', target_id: 'e1', reason: '운영시간 외', expires_at: null }];
  assert.deepEqual(extractBypassedReasons(reasons, []), reasons);
  assert.deepEqual(extractBypassedReasons([], reasons), reasons);
  assert.deepEqual(extractBypassedReasons(undefined, undefined), []);
});
