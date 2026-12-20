import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAffirmativePromptText,
  buildCancelFeedbackText,
  buildGlobalReportSubmittedText,
  buildPendingReport,
  buildPendingResolve,
  buildPersonalDetourFeedbackText,
  buildResolveAffirmativePromptText,
  buildResolveCancelFeedbackText,
  buildResolveSubmittedText,
  CHAT_REPORT_LABELS,
  CHAT_RESOLVE_LABELS,
  classifyChatFollowup,
  doesChatAnswerIndicateUnavailable,
  formatChatBotMessage,
  getSelectedPendingCandidate,
  getSelectedPendingResolveCandidate,
  messageMentionsReportsUnavailable,
  sanitizeReportCandidate,
  sanitizeResolveCandidate,
  selectPendingCandidate,
  selectPendingResolveCandidate,
} from '../src/chatReportFlow.js';
import { REPORTS_UNAVAILABLE_NOTICE } from '../src/schedule.js';

const NODES_BY_ID = {
  engineering1Elevator: { id: 'engineering1Elevator', name: '제1공학관 엘리베이터' },
  engineering1F4Hall: { id: 'engineering1F4Hall', name: '제1공학관 4층 복도' },
};

const EDGES_BY_ID = {
  eElev1: { id: 'eElev1', name: '제1공학관 1층 ↔ 엘리베이터' },
  eElev4: { id: 'eElev4', name: '제1공학관 4층 ↔ 엘리베이터' },
  engineering1F4HallToEntrance: {
    id: 'engineering1F4HallToEntrance',
    name: '제1공학관 4층 복도 ↔ 제1공학관 4층 출입구',
  },
};

test('buildPendingReport validates single report_candidate and filters unknown IDs', () => {
  const pending = buildPendingReport(
    {
      status: 'report_candidate',
      message: '제1공학관 엘리베이터(고장)을 선택할까요? 아직 제보를 등록하지 않았어요.',
      report_candidates: [
        {
          target_type: 'node',
          target_id: 'engineering1Elevator',
          reason: '고장',
          label: '제1공학관 엘리베이터',
          personal_edge_ids: ['eElev1', 'eElev4', 'unknownEdge', 'eElev1'],
        },
        {
          target_type: 'node',
          target_id: 'nonExistentNode',
          reason: '고장',
          label: '없는 시설',
          personal_edge_ids: ['eElev1'],
        },
      ],
    },
    { id: 'pending-1', nodesById: NODES_BY_ID, edgesById: EDGES_BY_ID },
  );

  assert.equal(pending.id, 'pending-1');
  assert.equal(pending.status, 'candidate');
  assert.equal(pending.candidates.length, 1);
  const selected = getSelectedPendingCandidate(pending);
  assert.equal(selected.target_id, 'engineering1Elevator');
  assert.deepEqual(selected.personal_edge_ids, ['eElev1', 'eElev4']);
});

test('buildPendingReport keeps multiple clarification candidates unselected until explicitly chosen', () => {
  const pending = buildPendingReport(
    {
      status: 'report_clarification',
      message: '어느 구간인가요? 아직 제보를 등록하지 않았어요.',
      report_candidates: [
        {
          target_type: 'node',
          target_id: 'engineering1F4Hall',
          reason: '폐쇄',
          label: '제1공학관 4층 복도',
          personal_edge_ids: ['engineering1F4HallToEntrance'],
        },
        {
          target_type: 'edge',
          target_id: 'engineering1F4HallToEntrance',
          reason: '폐쇄',
          label: '제1공학관 4층 복도 ↔ 제1공학관 4층 출입구',
          personal_edge_ids: ['engineering1F4HallToEntrance'],
        },
      ],
    },
    { id: 'pending-2', nodesById: NODES_BY_ID, edgesById: EDGES_BY_ID },
  );

  assert.equal(pending.status, 'clarification');
  assert.equal(pending.candidates.length, 2);
  assert.equal(getSelectedPendingCandidate(pending), null);

  // Unknown key leaves state unchanged
  const unchanged = selectPendingCandidate(pending, 'node:unknown:폐쇄');
  assert.equal(getSelectedPendingCandidate(unchanged), null);

  // Explicit selection picks edge candidate
  const chosen = selectPendingCandidate(pending, 'edge:engineering1F4HallToEntrance:폐쇄');
  assert.equal(getSelectedPendingCandidate(chosen)?.target_id, 'engineering1F4HallToEntrance');
});

test('buildPendingReport returns null for malformed, empty, or non-report responses', () => {
  assert.equal(
    buildPendingReport({ status: 'reply', message: '안녕', report_candidates: [] }),
    null,
  );
  assert.equal(
    buildPendingReport(
      {
        status: 'report_candidate',
        message: '?',
        report_candidates: [
          { target_type: 'node', target_id: 'ghostNode', reason: '고장', label: 'Ghost', personal_edge_ids: [] },
        ],
      },
      { nodesById: NODES_BY_ID, edgesById: EDGES_BY_ID },
    ),
    null,
  );
  assert.equal(
    sanitizeReportCandidate({ target_type: 'edge', target_id: 'eElev1', reason: '잘못된사유' }),
    null,
  );
});

test('classifyChatFollowup handles affirmative (응/웅) and cancel only while pendingReport exists', () => {
  const pending = buildPendingReport(
    {
      status: 'report_candidate',
      report_candidates: [
        {
          target_type: 'node',
          target_id: 'engineering1Elevator',
          reason: '고장',
          label: '제1공학관 엘리베이터',
          personal_edge_ids: ['eElev1'],
        },
      ],
    },
    { nodesById: NODES_BY_ID, edgesById: EDGES_BY_ID },
  );

  for (const text of ['응', '웅', '응!', '네.', '맞아요', 'ㅇㅇ', 'ok']) {
    assert.equal(classifyChatFollowup(text, pending), 'affirmative', `expected affirmative for ${text}`);
  }
  for (const text of ['취소', '취소해', '아니야', '안 할래', '그만!', 'cancel']) {
    assert.equal(classifyChatFollowup(text, pending), 'cancel', `expected cancel for ${text}`);
  }
  for (const text of ['치과대학에서 곰상까지 계단 없이', '1공 4층 통로 막혔어']) {
    assert.equal(classifyChatFollowup(text, pending), 'other', `expected other for ${text}`);
  }

  // Without an active pendingReport, short followups are treated normally
  assert.equal(classifyChatFollowup('응', null), 'other');
  assert.equal(classifyChatFollowup('취소', null), 'other');
});

test('affirmative, cancel, personal detour, and global copy use required labels and safe wording', () => {
  const singlePending = buildPendingReport(
    {
      status: 'report_candidate',
      report_candidates: [
        {
          target_type: 'node',
          target_id: 'engineering1Elevator',
          reason: '고장',
          label: '제1공학관 엘리베이터',
          personal_edge_ids: ['eElev1'],
        },
      ],
    },
    { nodesById: NODES_BY_ID, edgesById: EDGES_BY_ID },
  );
  const multiPending = buildPendingReport(
    {
      status: 'report_clarification',
      report_candidates: [
        {
          target_type: 'node',
          target_id: 'engineering1F4Hall',
          reason: '폐쇄',
          label: '제1공학관 4층 복도',
          personal_edge_ids: ['engineering1F4HallToEntrance'],
        },
        {
          target_type: 'edge',
          target_id: 'engineering1F4HallToEntrance',
          reason: '폐쇄',
          label: '제1공학관 4층 복도 ↔ 제1공학관 4층 출입구',
          personal_edge_ids: ['engineering1F4HallToEntrance'],
        },
      ],
    },
    { nodesById: NODES_BY_ID, edgesById: EDGES_BY_ID },
  );

  assert.equal(CHAT_REPORT_LABELS.personalDetour, '나만 우회하기');
  assert.equal(CHAT_REPORT_LABELS.globalReport, '전체 사용자에게 제보');
  assert.equal(CHAT_REPORT_LABELS.cancel, '취소');

  const singlePrompt = buildAffirmativePromptText(singlePending);
  assert.match(singlePrompt, /등록되지 않았어요/);
  assert.match(singlePrompt, /나만 우회하기/);
  assert.match(singlePrompt, /전체 사용자에게 제보/);
  assert.match(singlePrompt, /취소/);
  assert.doesNotMatch(singlePrompt, /계단|오프라인/);

  const multiPrompt = buildAffirmativePromptText(multiPending);
  assert.match(multiPrompt, /후보 중 하나/);
  assert.match(multiPrompt, /등록되지 않았어요/);
  assert.doesNotMatch(multiPrompt, /계단|오프라인/);

  const cancelText = buildCancelFeedbackText();
  assert.match(cancelText, /취소/);
  assert.match(cancelText, /유지/);
  assert.doesNotMatch(cancelText, /계단|오프라인/);

  const personalText = buildPersonalDetourFeedbackText(
    getSelectedPendingCandidate(singlePending),
    { hasRoute: true, noRoute: false },
  );
  assert.match(personalText, /현재 탭에서만/);
  assert.doesNotMatch(personalText, /계단|오프라인/);

  const globalText = buildGlobalReportSubmittedText(getSelectedPendingCandidate(singlePending));
  assert.match(globalText, /2시간/);
  assert.doesNotMatch(globalText, /계단|오프라인/);
});

test('doesChatAnswerIndicateUnavailable ignores default reports_available=false on candidate/clarification responses', () => {
  assert.equal(
    doesChatAnswerIndicateUnavailable({
      status: 'report_candidate',
      reports_available: false,
      message: '제1공학관 엘리베이터(고장)을 선택할까요? 아직 제보를 등록하지 않았어요.',
      report_candidates: [],
    }),
    false,
  );
  assert.equal(
    doesChatAnswerIndicateUnavailable({
      status: 'report_clarification',
      reports_available: false,
      message: '어느 구간인가요? 아직 제보를 등록하지 않았어요.',
      report_candidates: [],
    }),
    false,
  );
  assert.equal(
    doesChatAnswerIndicateUnavailable({
      status: 'report_candidate',
      reports_available: false,
      message: `제1공학관 엘리베이터(고장)을 선택할까요? ${REPORTS_UNAVAILABLE_NOTICE}`,
      report_candidates: [],
    }),
    true,
  );
  assert.equal(
    doesChatAnswerIndicateUnavailable({
      status: 'route',
      reports_available: false,
      message: '경로를 찾았어요.',
    }),
    true,
  );
  assert.equal(
    doesChatAnswerIndicateUnavailable({
      status: 'no_route',
      reports_available: false,
      message: '경로 없음',
    }),
    true,
  );
});

test('formatChatBotMessage avoids repeating storage unavailable warning when banner is active', () => {
  const raw = `제1공학관 엘리베이터(고장)을 선택할까요? 아직 제보를 등록하지 않았어요. ${REPORTS_UNAVAILABLE_NOTICE}`;
  assert.equal(messageMentionsReportsUnavailable(raw), true);
  assert.equal(
    formatChatBotMessage(raw, { reportsUnavailable: true }),
    '제1공학관 엘리베이터(고장)을 선택할까요? 아직 제보를 등록하지 않았어요.',
  );
  assert.equal(formatChatBotMessage(raw, { reportsUnavailable: false }), raw);
});

test('buildPendingResolve validates single vs multi candidates and filters unknown IDs or resolved status', () => {
  const single = buildPendingResolve(
    {
      status: 'resolve_candidate',
      message: '제1공학관 엘리베이터(고장) 통제를 해제할까요?',
      resolve_candidates: [
        {
          id: 'res-1',
          target_type: 'node',
          target_id: 'engineering1Elevator',
          reason: '고장',
          label: '제1공학관 엘리베이터',
          status: 'active',
          reported_at: '2026-12-17T03:00:00Z',
          expires_at: '2026-12-17T05:00:00Z',
          retained_until: '2026-12-18T03:00:00Z',
        },
        {
          id: 'res-ghost',
          target_type: 'node',
          target_id: 'unknownNodeId',
          reason: '고장',
          label: '없는 시설',
          status: 'active',
        },
      ],
    },
    { id: 'pending-res-1', nodesById: NODES_BY_ID, edgesById: EDGES_BY_ID },
  );

  assert.equal(single.id, 'pending-res-1');
  assert.equal(single.status, 'candidate');
  assert.equal(single.candidates.length, 1);
  assert.equal(getSelectedPendingResolveCandidate(single)?.id, 'res-1');

  const multi = buildPendingResolve(
    {
      status: 'resolve_clarification',
      message: '어느 제보를 해제할까요?',
      resolve_candidates: [
        {
          id: 'res-a',
          target_type: 'node',
          target_id: 'engineering1Elevator',
          reason: '고장',
          label: '제1공학관 엘리베이터',
          status: 'active',
        },
        {
          id: 'res-b',
          target_type: 'edge',
          target_id: 'engineering1F4HallToEntrance',
          reason: '폐쇄',
          label: '',
          status: 'advisory',
        },
      ],
    },
    { id: 'pending-res-2', nodesById: NODES_BY_ID, edgesById: EDGES_BY_ID },
  );

  assert.equal(multi.status, 'clarification');
  assert.equal(multi.candidates.length, 2);
  assert.equal(getSelectedPendingResolveCandidate(multi), null);
  assert.equal(multi.candidates[1].label, '제1공학관 4층 복도 ↔ 제1공학관 4층 출입구');

  const chosen = selectPendingResolveCandidate(multi, 'res-b');
  assert.equal(getSelectedPendingResolveCandidate(chosen)?.id, 'res-b');

  // Resolved status or missing id is rejected
  assert.equal(
    sanitizeResolveCandidate(
      {
        id: 'res-done',
        target_type: 'node',
        target_id: 'engineering1Elevator',
        reason: '고장',
        status: 'resolved',
      },
      { nodesById: NODES_BY_ID },
    ),
    null,
  );
  assert.equal(
    sanitizeResolveCandidate(
      {
        id: '',
        target_type: 'node',
        target_id: 'engineering1Elevator',
        reason: '고장',
        status: 'active',
      },
      { nodesById: NODES_BY_ID },
    ),
    null,
  );
});

test('classifyChatFollowup and copy helpers work for pendingResolve without auto-submitting', () => {
  const pendingResolve = buildPendingResolve(
    {
      status: 'resolve_candidate',
      resolve_candidates: [
        {
          id: 'res-1',
          target_type: 'node',
          target_id: 'engineering1Elevator',
          reason: '고장',
          label: '제1공학관 엘리베이터',
          status: 'advisory',
        },
      ],
    },
    { nodesById: NODES_BY_ID, edgesById: EDGES_BY_ID },
  );

  assert.equal(classifyChatFollowup('네', pendingResolve), 'affirmative');
  assert.equal(classifyChatFollowup('취소', pendingResolve), 'cancel');
  assert.equal(classifyChatFollowup('도서관으로 가는 길', pendingResolve), 'other');

  assert.equal(CHAT_RESOLVE_LABELS.confirmResolve, '통제 해제 제보');
  assert.equal(CHAT_RESOLVE_LABELS.cancel, '취소');

  const prompt = buildResolveAffirmativePromptText(pendingResolve);
  assert.match(prompt, /반영되지 않았어요/);
  assert.match(prompt, /통제 해제 제보/);
  assert.match(prompt, /취소/);

  const cancelText = buildResolveCancelFeedbackText();
  assert.match(cancelText, /취소/);
  assert.match(cancelText, /유지/);

  const submittedText = buildResolveSubmittedText(getSelectedPendingResolveCandidate(pendingResolve));
  assert.match(submittedText, /통제 해제 제보가 반영/);
});

test('doesChatAnswerIndicateUnavailable ignores default reports_available=false on resolve responses', () => {
  assert.equal(
    doesChatAnswerIndicateUnavailable({
      status: 'resolve_candidate',
      reports_available: false,
      message: '제1공학관 엘리베이터 통제를 해제할까요?',
      resolve_candidates: [],
    }),
    false,
  );
  assert.equal(
    doesChatAnswerIndicateUnavailable({
      status: 'resolve_clarification',
      reports_available: false,
      message: '어느 제보를 해제할까요?',
      resolve_candidates: [],
    }),
    false,
  );
  assert.equal(
    doesChatAnswerIndicateUnavailable({
      status: 'resolve_candidate',
      reports_available: false,
      message: `제1공학관 엘리베이터 통제를 해제할까요? ${REPORTS_UNAVAILABLE_NOTICE}`,
      resolve_candidates: [],
    }),
    true,
  );
});
