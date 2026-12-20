"""Offline integration tests: real SDK types, fake Gemini and routing handlers."""

import copy
import time
import unittest
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
import httpx
from google.genai import types
from google.genai import errors
from pydantic import ValidationError

from backend.agent import (
    SYSTEM_INSTRUCTION, AgentUnavailable, ChatRequest, RouteAgent, error_reply, generation_config, run_chat,
)
from backend.graph import load_graph
from backend.main import app, routes
from backend.reports import MemoryStore, ReportRequest, StoreUnavailable
from backend.restrictions import known_edge_ids
from backend.routing import canonicalize_place_text, search_places
from backend.tools import (
    FindRouteArgs, ProposeReportArgs, ToolExecutor, report_candidates, resolve_current_location_place,
)


PLACES = [{"id": "start", "name": "출발지"}, {"id": "end", "name": "목적지"}]
ROUTE = {
    "status": "ok", "nodes": PLACES,
    "edges": [{"id": "edge1", "from": "start", "to": "end",
               "kind": "indoorPath", "condition": "flat"}],
}
ARGS = {"start_node_id": "start", "end_node_id": "end",
        "exclude_conditions": ["stair"]}


def text_response(text):
    return types.GenerateContentResponse(candidates=[types.Candidate(
        content=types.Content(role="model", parts=[types.Part.from_text(text=text)])
    )])


def calls_response(*calls):
    return types.GenerateContentResponse(candidates=[types.Candidate(
        content=types.Content(role="model", parts=[
            types.Part(function_call=types.FunctionCall(id=f"call-{i}", name=name, args=args),
                       thought_signature=b"test-signature")
            for i, (name, args) in enumerate(calls)
        ])
    )])


def setup_agent(responses, route_result=None, **limits):
    captured = []
    replies = iter(responses)

    def generate(**kwargs):
        captured.append(copy.deepcopy(kwargs))
        return next(replies)

    client = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
    route_handler = Mock(return_value=route_result if route_result is not None else ROUTE)
    executor = ToolExecutor({
        "search_places": lambda query: {"matches": PLACES},
        "find_route": route_handler,
    })
    return RouteAgent(client, "test-model", **limits), executor, captured, route_handler


class AgentTests(unittest.TestCase):
    def test_search_route_explanation_and_original_route(self):
        """장소 검색과 경로 계산 결과를 받아 길 안내를 반환하는지 확인."""
        search = calls_response(("search_places", {"query": "장소"}))
        agent, executor, captured, handler = setup_agent([
            search, calls_response(("find_route", ARGS)), text_response("계단 없이 이동하세요.")
        ])
        reply = agent.chat(ChatRequest(message="계단 없이 가줘"), executor)
        self.assertEqual(reply.status, "route")
        self.assertEqual(reply.message, "경로를 찾았어요. 아래 안내를 확인하세요.")
        self.assertEqual([n.id for n in reply.route.nodes], ["start", "end"])
        self.assertIsNone(reply.route.distance_m)
        handler.assert_called_once_with(**ARGS, metric="cost", exclude_kinds=[], excluded_edge_ids=[], allow_exceptions=False)
        # Full model content/signatures and matching call IDs are sent back.
        self.assertEqual(captured[1]["contents"][1], search.candidates[0].content)
        self.assertEqual(captured[1]["contents"][2].role, "user")
        self.assertEqual(captured[1]["contents"][2].parts[0].function_response.id, "call-0")

    def test_distance_request_reuses_map_routing(self):
        args = {"start_node_id": "bearStatue", "end_node_id": "libraryEntranceF3", "metric": "distance"}
        agent, _, _, _ = setup_agent([
            calls_response(
                ("search_places", {"query": args["start_node_id"]}),
                ("search_places", {"query": args["end_node_id"]}),
            ),
            calls_response(("find_route", args)),
            text_response("거리 기준으로 찾았어요."),
        ])
        reply = agent.chat(ChatRequest(message="곰상에서 도서관 3층 출입구까지 최단거리로 찾아줘"), ToolExecutor())
        manual = routes(FindRouteArgs(**args))
        self.assertEqual(reply.status, "route")
        self.assertEqual(reply.route.metric, "distance")
        self.assertEqual(reply.route.distance_m, manual["distance_m"])
        self.assertGreater(reply.route.distance_m, 0)
        self.assertEqual([n.id for n in reply.route.nodes], [n["id"] for n in manual["nodes"]])
        self.assertIsNone(reply.route.total_cost)

    def test_chat_preserves_request_blocks_and_no_route_reasons(self):
        args = dict(start_node_id="bearStatue", end_node_id="libraryEntranceF3", metric="distance")
        # The first segment is the only measured exit. The second has a detour.
        first, second = routes(FindRouteArgs(**args))["edges"][:2]
        for blocked, status in [([second["id"]], "route"), ([first["id"]], "no_route")]:
            agent, _, _, _ = setup_agent([
                calls_response(
                    ("search_places", {"query": args["start_node_id"]}),
                    ("search_places", {"query": args["end_node_id"]}),
                ),
                calls_response(("find_route", args)),
                text_response("결과"),
            ])
            direct = routes(FindRouteArgs(**args, excluded_edge_ids=blocked))
            reply = agent.chat(ChatRequest(message="최단거리", excluded_edge_ids=blocked), ToolExecutor())
            self.assertEqual(reply.status, status)
            self.assertEqual(reply.model_dump(mode="json")["bypassed_reasons"], direct["bypassed_reasons"])
            if reply.route:
                self.assertEqual([e.id for e in reply.route.edges], [e["id"] for e in direct["edges"]])

    def test_model_cannot_enable_fallback_by_itself(self):
        agent, executor, _, handler = setup_agent([
            calls_response(("search_places", {"query": "장소"})),
            calls_response(("find_route", {**ARGS, "allow_exceptions": True})),
            text_response("결과"),
        ])
        agent.chat(ChatRequest(message="계단 피하기"), executor)
        self.assertFalse(handler.call_args.kwargs["allow_exceptions"])

    def test_distance_with_exclusions_asks_for_priority(self):
        agent, executor, _, handler = setup_agent([
            calls_response(("search_places", {"query": "출발지"})),
            calls_response(("find_route", {**ARGS, "metric": "distance"})),
        ])
        reply = agent.chat(ChatRequest(message="계단 없이 최단거리로 찾아줘"), executor)
        self.assertEqual(reply.status, "reply")
        self.assertIn("우선", reply.message)
        handler.assert_not_called()

    def test_distance_without_measured_path_explains_why(self):
        args = {"start_node_id": "bearStatue", "end_node_id": "engineering1EntranceF4", "metric": "distance"}
        agent, _, _, _ = setup_agent([
            calls_response(
                ("search_places", {"query": args["start_node_id"]}),
                ("search_places", {"query": args["end_node_id"]}),
            ),
            calls_response(("find_route", args)),
        ])
        reply = agent.chat(ChatRequest(message="제1공학관 4층 출입구까지 최단거리로 찾아줘"), ToolExecutor())
        self.assertEqual(reply.status, "no_route")
        self.assertIn("거리 정보", reply.message)

    def test_missing_floor_lists_selectable_entrances(self):
        agent, _, _, _ = setup_agent([
            calls_response(("search_places", {"query": "인문관 2층 출입구"})),
        ])
        executor = ToolExecutor()
        reply = agent.chat(ChatRequest(message="2공학관 3층에서 인문관 2층까지 실내 위주로 찾아줘"), executor)
        self.assertEqual(reply.status, "reply")
        self.assertIn("인문관 1층 출입구", reply.message)
        self.assertIsNone(reply.route)
        self.assertNotIn("humanityEntranceF1", executor.known_node_ids)

    def test_ambiguity_question_without_route(self):
        """장소가 모호하면 경로 계산 전에 되묻는지 확인."""
        agent, executor, _, handler = setup_agent([text_response("어느 공학관으로 갈까요?")])
        reply = agent.chat(ChatRequest(message="공학관으로 가줘"), executor)
        self.assertEqual(reply.status, "reply")
        self.assertIsNone(reply.route)
        handler.assert_not_called()

    def test_unknown_tool_and_unsearched_ids_do_not_execute(self):
        """미등록 도구와 확인되지 않은 노드 ID의 실행을 차단하는지 확인."""
        executor = ToolExecutor({"find_route": Mock()})
        self.assertEqual(executor.execute("run_python", {})["code"], "unknown_tool")
        self.assertEqual(executor.execute("find_route", ARGS)["code"], "search_places_first")
        executor.handlers["find_route"].assert_not_called()

    def test_invalid_conditions_and_extra_fields_rejected(self):
        """잘못된 제외 조건과 추가 입력을 거부하는지 확인."""
        executor = ToolExecutor({})
        for args in [{**ARGS, "exclude_conditions": ["stairs"]}, {**ARGS, "code": "anything"}]:
            self.assertEqual(executor.execute("find_route", args)["code"], "invalid_arguments")

    def test_no_route_has_no_fabricated_path(self):
        """조건에 맞는 경로가 없을 때 빈 경로를 반환하는지 확인."""
        agent, executor, _, _ = setup_agent([
            calls_response(("search_places", {"query": "장소"})),
            calls_response(("find_route", ARGS)), text_response("계단으로 가세요."),
        ], {"status": "no_route"})
        reply = agent.chat(ChatRequest(message="계단 없이"), executor)
        self.assertEqual(reply.status, "no_route")
        self.assertIsNone(reply.route)
        self.assertNotIn("계단으로", reply.message)

    def test_constraints_cannot_be_relaxed_in_same_request(self):
        """같은 요청에서 필수 제외 조건을 유지하는지 확인."""
        executor = ToolExecutor({
            "search_places": lambda query: {"matches": PLACES},
            "find_route": Mock(return_value={"status": "no_route"}),
        })
        executor.execute("search_places", {"query": "장소"})
        executor.execute("find_route", ARGS)
        result = executor.execute("find_route", {**ARGS, "exclude_conditions": []})
        self.assertEqual(result["code"], "constraints_changed")
        self.assertEqual(executor.handlers["find_route"].call_count, 1)

    def test_exception_route_includes_the_server_notice(self):
        alternative = copy.deepcopy(ROUTE)
        alternative["edges"][0].update(condition="stair", is_exception=True)
        alternative["exception_notice"] = "대안 경로에 계단 구간 1개를 포함했어요."
        agent, executor, _, _ = setup_agent([
            calls_response(("search_places", {"query": "장소"})),
            calls_response(("find_route", {**ARGS, "allow_exceptions": True})),
            text_response("목적지까지 이동하세요."),
        ], alternative)
        reply = agent.chat(ChatRequest(message="필요하면 계단 허용", allow_exceptions=True), executor)
        self.assertEqual(reply.status, "route")
        self.assertEqual(reply.message, "경로를 찾았어요. 아래 안내를 확인하세요.")
        self.assertEqual(reply.route.exception_notice, alternative["exception_notice"])
        self.assertTrue(reply.route.edges[0].is_exception)

    def test_bad_route_results_never_reach_map(self):
        """잘못된 경로 결과를 지도에 전달하지 않는지 확인."""
        bad_routes = []
        wrong_condition = copy.deepcopy(ROUTE)
        wrong_condition["edges"][0]["condition"] = "stair"
        bad_routes.append(wrong_condition)
        wrong_endpoint = copy.deepcopy(ROUTE)
        wrong_endpoint["nodes"] = list(reversed(PLACES))
        bad_routes.append(wrong_endpoint)
        bad_routes.append({"status": "ok", "nodes": PLACES, "edges": []})
        for route in bad_routes:
            with self.subTest(route=route):
                executor = ToolExecutor({
                    "search_places": lambda query: {"matches": PLACES},
                    "find_route": lambda **kwargs: route,
                })
                executor.execute("search_places", {"query": "장소"})
                with self.assertLogs("backend.tools", level="ERROR"):
                    self.assertEqual(executor.execute("find_route", ARGS)["code"], "invalid_tool_result")

    def test_missing_routing_is_explicit(self):
        """길찾기 모듈이 없을 때 상태를 알려주는지 확인."""
        agent, _, _, _ = setup_agent([calls_response(("search_places", {"query": "정문"}))])
        reply = agent.chat(ChatRequest(message="정문"), ToolExecutor({}))
        self.assertEqual(reply.error_code, "routing_not_ready")
        self.assertIsNone(reply.route)

    def test_unknown_tool_can_be_corrected(self):
        """등록되지 않은 도구를 요청한 뒤 올바른 호출로 재시도하는지 확인."""
        agent, executor, _, _ = setup_agent([
            calls_response(("bad_tool", {})),
            calls_response(("search_places", {"query": "장소"})),
            text_response("어느 장소인가요?"),
        ])
        self.assertEqual(agent.chat(ChatRequest(message="안내"), executor).status, "reply")

    def test_failed_second_route_does_not_return_first_route(self):
        """두 번째 경로 계산이 실패하면 이전 경로를 반환하지 않는지 확인."""
        agent, executor, _, handler = setup_agent([
            calls_response(("search_places", {"query": "장소"})),
            calls_response(("find_route", ARGS)),
            calls_response(("find_route", ARGS)),
            text_response("다시 안내합니다."),
        ])
        handler.side_effect = [ROUTE, {"status": "no_route"}]
        reply = agent.chat(ChatRequest(message="안내"), executor)
        self.assertEqual(reply.status, "no_route")
        self.assertIsNone(reply.route)

    def test_same_start_and_end_is_a_valid_zero_edge_route(self):
        """출발지와 목적지가 같으면 이동 구간이 없는 경로를 인정하는지 확인."""
        agent, executor, _, _ = setup_agent([
            calls_response(("search_places", {"query": "장소"})),
            calls_response(("find_route", {"start_node_id": "start", "end_node_id": "start"})),
            text_response("이미 목적지에 있어요."),
        ], {"status": "ok", "nodes": [PLACES[0]], "edges": []})
        reply = agent.chat(ChatRequest(message="안내"), executor)
        self.assertEqual(reply.status, "route")
        self.assertEqual(reply.route.edges, [])

    def test_round_limit_and_parallel_call_limit(self):
        """Gemini 요청 횟수와 도구 호출 수를 제한하는지 확인."""
        agent, executor, _, _ = setup_agent([
            calls_response(("search_places", {"query": "장소"}))
        ], max_rounds=1)
        self.assertEqual(agent.chat(ChatRequest(message="안내"), executor).error_code, "step_limit")
        agent, executor, _, _ = setup_agent([
            calls_response(("search_places", {"query": "A"}), ("search_places", {"query": "B"}))
        ], max_calls=1)
        self.assertEqual(agent.chat(ChatRequest(message="안내"), executor).error_code, "step_limit")

    def test_empty_provider_response(self):
        """Gemini가 빈 응답을 보내면 오류를 알려주는지 확인."""
        agent, executor, _, _ = setup_agent([types.GenerateContentResponse()])
        self.assertEqual(agent.chat(ChatRequest(message="안녕"), executor).error_code, "empty_response")

    def test_history_is_text_only_and_current_route_is_recomputed(self):
        """대화 이력은 텍스트로 전달하고 경로는 현재 요청 기준으로 계산하는지 확인."""
        agent, executor, captured, _ = setup_agent([text_response("출발지가 어디인가요?")])
        reply = agent.chat(ChatRequest(message="거기로 가줘", history=[
            {"role": "user", "content": "도서관"},
            {"role": "assistant", "content": "이전 안내"},
        ]), executor)
        self.assertEqual([c.role for c in captured[0]["contents"]], ["user", "model", "user"])
        self.assertIsNone(reply.route)


class CurrentLocationTests(unittest.TestCase):
    def setUp(self):
        self.graph = load_graph()

    def agent_for(self, responses, route):
        captured = []
        replies = iter(responses)

        def generate(**kwargs):
            captured.append(copy.deepcopy(kwargs))
            return next(replies)

        client = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
        handler = Mock(return_value=route)
        search = Mock(return_value={"matches": PLACES})
        executor = ToolExecutor({"search_places": search, "find_route": handler})
        return RouteAgent(client, "test-model"), executor, captured, handler, search

    @staticmethod
    def route_from(start_id):
        return {
            "status": "ok",
            "nodes": [{"id": start_id, "name": "시작"}, {"id": "end", "name": "목적지"}],
            "edges": [{"id": "edge1", "from": start_id, "to": "end", "kind": "outdoorPath", "condition": "flat"}],
        }

    def test_valid_location_preregisters_and_names_start(self):
        args = {"start_node_id": "dentalJc", "end_node_id": "end"}
        agent, executor, captured, handler, search = self.agent_for(
            [calls_response(("search_places", {"query": "목적지"})), calls_response(("find_route", args)),
             text_response("완료")],
            self.route_from("dentalJc"),
        )
        reply = agent.chat(ChatRequest(message="여기서 목적지까지", current_location_node_id="dentalJc"), executor)
        self.assertIn("dentalJc", executor.known_node_ids)
        search.assert_called_once_with(query="목적지")
        handler.assert_called_once()
        instruction = captured[0]["config"].system_instruction
        self.assertIn("name='치과대학 분기점'", instruction)
        self.assertIn("start_node_id='dentalJc'", instruction)
        self.assertEqual(reply.status, "route")
        self.assertEqual(reply.message, "현재 위치와 가장 가까운 치과대학 분기점에서 출발하는 경로를 찾았어요. 아래 안내를 확인하세요.")

    def test_explicit_different_start_keeps_plain_message(self):
        args = {"start_node_id": "start", "end_node_id": "end"}
        agent, executor, _, _, _ = self.agent_for(
            [calls_response(("search_places", {"query": "x"})), calls_response(("find_route", args)),
             text_response("완료")],
            self.route_from("start"),
        )
        reply = agent.chat(ChatRequest(message="출발에서 목적지", current_location_node_id="dentalJc"), executor)
        self.assertEqual(reply.status, "route")
        self.assertEqual(reply.message, "경로를 찾았어요. 아래 안내를 확인하세요.")

    def test_absent_location_keeps_base_instruction(self):
        agent, executor, captured, _, _ = self.agent_for([text_response("안녕")], ROUTE)
        agent.chat(ChatRequest(message="안녕"), executor)
        self.assertEqual(captured[0]["config"].system_instruction, SYSTEM_INSTRUCTION)
        self.assertEqual(executor.known_node_ids, set())

    def test_raw_coordinates_rejected(self):
        with self.assertRaises(ValidationError):
            ChatRequest(message="여기서", latitude=37.3, longitude=127.1)
        client = TestClient(app)
        reply = client.post("/api/chat", json={"message": "여기서", "latitude": 37.3, "longitude": 127.1})
        self.assertEqual(reply.status_code, 422)

    def test_unknown_and_unmapped_nodes_fail_closed(self):
        client = TestClient(app)
        for node_id in ["no-such-node", "engineering1Elevator", "engineering1F1Hall"]:
            with self.subTest(node_id=node_id):
                self.assertIsNone(resolve_current_location_place(node_id, self.graph))
                agent, executor, captured, _, _ = self.agent_for([text_response("호출되면 안 됨")], ROUTE)
                reply = agent.chat(ChatRequest(message="여기서", current_location_node_id=node_id), executor)
                self.assertEqual(reply, error_reply("invalid_current_location"))
                self.assertEqual(captured, [])
                self.assertEqual(executor.known_node_ids, set())
                response = client.post("/api/chat", json={"message": "여기서", "current_location_node_id": node_id})
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()["detail"]["code"], "unknown_current_location")

    def test_instruction_scope_rules(self):
        place = resolve_current_location_place("dentalJc", self.graph)
        self.assertEqual(place.name, "치과대학 분기점")
        instruction = generation_config(place).system_instruction
        self.assertTrue(instruction.startswith(SYSTEM_INSTRUCTION))
        for expected in ["명시적으로 요청", "마무리하는", "곰상까지 계단 없이", "출발지를 질문", "정문에서 곰상까지",
                         "명시한 출발지를 우선", "propose_report"]:
            self.assertIn(expected, instruction)
        self.assertEqual(generation_config().system_instruction, SYSTEM_INSTRUCTION)

    def test_oversized_int_coordinate_returns_none_instead_of_overflow(self):
        graph = self.graph.copy()
        graph.add_node("hugeCoord", name="과대 좌표", latitude=10**400, longitude=127.127)
        self.assertIsNone(resolve_current_location_place("hugeCoord", graph))


class ReportIntentTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)
        self.enterContext(patch.dict("os.environ", {"GEMINI_API_KEY": "test", "GEMINI_MODEL": "fake"}))
        sdk = self.enterContext(patch("backend.agent.genai.Client"))
        self.generate = sdk.return_value.__enter__.return_value.models.generate_content
        self.store = self.enterContext(patch("backend.main.get_store"))
        self.tool_store = self.enterContext(patch("backend.tools.get_store"))

    def tearDown(self):
        self.store.assert_not_called()
        self.tool_store.assert_not_called()

    def propose(self, message, query, reason="폐쇄", **context):
        self.generate.return_value = calls_response(("propose_report", {"query": query, "reason": reason}))
        return self.client.post("/api/chat", json={"message": message, **context}).raise_for_status().json()

    def test_route_context_does_not_override_departure_or_personal_exclusions(self):
        agent, executor, _, handler = setup_agent([
            calls_response(("search_places", {"query": "장소"})),
            calls_response(("find_route", {**ARGS, "departure_at": "2026-12-18T11:00:00+09:00"})),
            text_response("경로"),
        ])
        request = ChatRequest(message="다시 찾아줘", route_edge_ids=["engineering1F4HallToEntrance"],
                              excluded_edge_ids=["engineering1F4HallToStair"],
                              departure_at="2026-12-17T19:00:00+09:00")
        self.assertEqual(agent.chat(request, executor).status, "route")
        self.assertEqual(handler.call_args.kwargs["departure_at"], request.departure_at)
        self.assertEqual(handler.call_args.kwargs["excluded_edge_ids"], request.excluded_edge_ids)

    def test_single_context_edge_is_resolved_from_graph(self):
        edge = "engineering1F4HallToEntrance"
        reply = self.propose("이 구간 막혔어", "이 구간", route_edge_ids=[edge])
        candidate, = reply["report_candidates"]
        self.assertEqual((candidate["target_type"], candidate["target_id"]), ("edge", edge))

    def test_report_wording_variations(self):
        edge = "engineering1F4HallToEntrance"
        for message, query in [
            ("이 길이 막혔어", "이 길이"),
            ("이 길은 못 가", "이 길은"),
            ("여기로 갈 수 없어", "여기로"),
            ("이 구간으로 통행할 수 없어", "이 구간으로"),
        ]:
            with self.subTest(message=message):
                reply = self.propose(message, query, route_edge_ids=[edge])
                self.assertEqual(reply["status"], "report_candidate")
                self.assertEqual(reply["report_candidates"][0]["target_id"], edge)

    def test_hall_and_incident_edges_require_clarification(self):
        edge = "engineering1F4HallToEntrance"
        reply = self.propose("1공 4층 통로 막혔어", "1공 4층 통로", route_edge_ids=[edge],
                             excluded_edge_ids=["engineering1F4HallToStair"],
                             departure_at="2026-12-17T19:00:00+09:00")
        self.assertEqual(reply["status"], "report_clarification")
        choices = reply["report_candidates"]
        self.assertEqual([item["target_id"] for item in choices[:2]], ["engineering1F4Hall", edge])
        graph = load_graph()
        self.assertEqual(len(choices), 4)
        for item in choices:
            self.assertEqual(item["reason"], "폐쇄")
            self.assertTrue(known_edge_ids(graph, item["personal_edge_ids"]))
            if item["target_type"] == "node":
                self.assertIn(item["target_id"], graph)
            else:
                self.assertEqual(item["personal_edge_ids"], [item["target_id"]])

    def test_elevator_repeated_requests_only_return_candidates(self):
        for _ in range(2):
            reply = self.propose("1공 엘리베이터 고장났어", "1공 엘리베이터", "고장")
            self.assertEqual(reply["status"], "report_candidate")
            candidate, = reply["report_candidates"]
            self.assertEqual((candidate["target_type"], candidate["target_id"], candidate["reason"]),
                             ("node", "engineering1Elevator", "고장"))
            self.assertEqual(set(candidate["personal_edge_ids"]),
                             {edge["id"] for edge in load_graph()["engineering1Elevator"].values()})

    def test_model_cannot_force_proposal_for_ambiguous_or_non_report_messages(self):
        for message, query, reason in [
            ("공학관 3층 복도 막혔어", "공학관 3층 복도", "폐쇄"),
            ("1공 엘리베이터 고장난 거 아니야", "1공 엘리베이터", "고장"),
            ("아까 막혔던 1공 4층 통로 이제 열렸어", "1공 4층 통로", "폐쇄"),
            ("1공 엘리베이터 고장 났어?", "1공 엘리베이터", "고장"),
            ("아니야, 제보 취소할래", "1공 엘리베이터", "고장"),
            ("이 경로에서 1공 4층 계단 구간만 빼줘", "1공 4층 계단", "폐쇄"),
            ("engineering1Fake 막혔어", "engineering1Fake", "폐쇄"),
            ("1공 엘리베이터 고장났어", "1공", "고장"),
            ("1공 99층 통로 막혔어", "1공 99층 통로", "폐쇄"),
            ("여기 막혔어", "제1공학관 4층 복도", "폐쇄"),
        ]:
            with self.subTest(message=message):
                reply = self.propose(message, query, reason)
                self.assertEqual((reply["status"], reply["report_candidates"]), ("reply", []))

    def test_unknown_route_edge_and_model_injected_id(self):
        response = self.client.post("/api/chat", json={"message": "여기 막혔어", "route_edge_ids": ["fake"]})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"]["code"], "unknown_route_edge")
        self.generate.assert_not_called()
        self.generate.return_value = calls_response(("propose_report", {
            "query": "1공 엘리베이터", "reason": "고장", "target_id": "fake",
        }))
        reply = self.client.post("/api/chat", json={"message": "1공 엘리베이터 고장났어"}).json()
        self.assertEqual(reply["error_code"], "invalid_report_arguments")
        self.assertEqual(reply["report_candidates"], [])

    def test_provider_timeout_never_submits(self):
        self.generate.side_effect = httpx.ReadTimeout("timeout")
        response = self.client.post("/api/chat", json={"message": "1공 엘리베이터 고장났어"})
        self.assertEqual(response.status_code, 504)
        self.assertEqual(response.json()["detail"]["code"], "ai_timeout")


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 17, tzinfo=UTC)
        self.store = MemoryStore(lambda: self.now)
        self.addCleanup(self.store.db.close)
        self.target = dict(target_type="node", target_id="engineering1Elevator")
        self.first = self.store.register(ReportRequest(**self.target, reason="고장"), "offline")
        for module in ("backend.agent", "backend.tools"):
            self.enterContext(patch(module + ".get_store", return_value=self.store))
        self.register = self.enterContext(patch.object(self.store, "register", wraps=self.store.register))
        self.resolve = self.enterContext(patch.object(self.store, "resolve", wraps=self.store.resolve))

    def propose(self, message, query="1공 엘리베이터", **kwargs):
        call = calls_response(("propose_resolve", dict(query=query, **kwargs)))
        agent, executor, _, _ = setup_agent([call])
        return agent.chat(ChatRequest(message=message), executor)

    def test_recovery_confirmation_never_writes(self):
        reply = self.propose("제1공학관 승강기 이제 괜찮아졌어")
        self.assertEqual(reply.status, "resolve_candidate")
        self.assertEqual(reply.resolve_candidates[0].id, self.first.id)
        self.assertIn("아직 해제되지 않았어요", reply.message)
        self.register.assert_not_called()
        self.resolve.assert_not_called()
        self.assertEqual(self.store.active(), [self.first])

    def test_ambiguous_and_reason_filtered_recovery(self):
        self.now += timedelta(hours=2)
        self.store.register(ReportRequest(**self.target, reason="공사"), "offline")
        message = "1공 엘리베이터 고쳐졌어"
        reply = self.propose(message)
        self.assertEqual(reply.status, "resolve_clarification")
        self.assertEqual([r.status for r in reply.resolve_candidates], ["active", "advisory"])
        reply = self.propose(message, reason="고장")
        self.assertEqual(reply.resolve_candidates[0].id, self.first.id)
        self.resolve.assert_not_called()

    def test_no_unsubstantiated_or_negative_recovery(self):
        for text in ("고장났어", "아직 안 고쳐졌어", "정상인가요", "고쳐졌니", "열렸어?",
                     "정상 아니야", "복구 취소", "통제 풀렸지만 막혀", "이용 중"):
            self.assertEqual(self.propose("1공 엘리베이터 " + text).status, "reply")
        self.assertEqual(self.propose("11공 엘리베이터 복구").status, "reply")
        self.assertEqual(self.propose("1공 엘리베이터 복구", target_id="x").error_code,
                         "invalid_resolve_arguments")
        self.assertEqual(report_candidates("1공 엘리베이터 고장 수리 끝났어",
                                          ProposeReportArgs(query="1공 엘리베이터", reason="고장"), []), [])
        self.resolve.assert_not_called()

    def test_duplicate_edge_names_use_endpoints_and_resolve_by_id(self):
        graph = load_graph().copy()
        edges = list(graph.edges(data=True))[:2]
        for _, _, data in edges:
            data["name"] = "임시 연결 통로"
            self.store.register(ReportRequest(target_type="edge", target_id=data["id"], reason="폐쇄"), "offline")
        with patch("backend.routing.load_graph", return_value=graph):
            recent = ToolExecutor().execute("list_recent_reports", {})["reports"][1:]
            self.assertEqual(len({r["label"] for r in recent}), 2)
            for item, (u, v, data) in zip(recent, edges):
                self.assertIn(graph.nodes[u]["name"], item["label"])
                self.assertIn(graph.nodes[v]["name"], item["label"])
                self.assertEqual(item["avoid_edge_ids"], [data["id"]])
                reply = self.propose(data["id"] + " 열렸어", data["id"])
                self.assertEqual(reply.status, "resolve_candidate")
                self.assertEqual(reply.resolve_candidates[0].target_id, data["id"])
        self.resolve.assert_not_called()

    def test_disabled_and_unavailable(self):
        with patch("backend.agent.reports_disabled", return_value=True):
            self.assertIn("저장소", self.propose("1공 엘리베이터 정상").message)
        with patch("backend.tools.reports_disabled", return_value=True):
            self.assertEqual(ToolExecutor().execute("list_recent_reports", {}),
                             {"reports_available": False, "reports": []})
        with patch.object(self.store, "recent", side_effect=StoreUnavailable):
            with self.assertRaises(StoreUnavailable):
                self.propose("1공 엘리베이터 정상")
            with self.assertRaises(StoreUnavailable):
                ToolExecutor().execute("list_recent_reports", {})

    def test_grounded_exclusions_in_real_routing(self):
        self.now += timedelta(hours=2)
        args = dict(start_node_id="engineering1F1Hall", end_node_id="engineering1Elevator")
        for name, params, key in [("list_recent_reports", {}, "reports"),
                                  ("search_avoid_targets", {"query": "1공 엘리베이터"}, "matches")]:
            executor = ToolExecutor()
            executor.known_node_ids.update(args.values())
            bad = executor.execute("find_route", dict(args, excluded_edge_ids=["invented"]))
            self.assertEqual(bad, {"status": "error", "code": "search_avoid_targets_first"})
            ungrounded = executor.execute("find_route", dict(args, excluded_edge_ids=["engineering1F1HallToElevator"]))
            self.assertEqual(ungrounded["code"], "search_avoid_targets_first")
            target = executor.execute(name, params)[key][0]
            self.assertEqual(target["label"], "제1공학관 엘리베이터")
            ids = target["avoid_edge_ids"]
            self.assertEqual(executor.known_avoid_edge_ids, set(ids))
            if name == "list_recent_reports":
                self.assertEqual(target["status"], "advisory")
            route = executor.execute("find_route", dict(args, excluded_edge_ids=ids[:1] * 2))
            self.assertEqual(route["status"], "ok")
            self.assertEqual(route["excluded_edge_ids"], ids[:1])
            blocked = executor.execute("find_route", dict(args, excluded_edge_ids=ids))
            self.assertEqual(blocked["status"], "no_route")
            self.assertEqual(blocked["excluded_edge_ids"], ids)

    def test_chat_no_route_preserves_excluded_edge_ids(self):
        self.now += timedelta(hours=2)
        args = dict(start_node_id="engineering1F1Hall", end_node_id="engineering1Elevator")
        ids = [data["id"] for data in load_graph()["engineering1Elevator"].values()]
        executor = ToolExecutor()
        executor.known_node_ids.update(args.values())
        agent, _, _, _ = setup_agent([
            calls_response(("list_recent_reports", {})),
            calls_response(("find_route", dict(args, excluded_edge_ids=ids))),
        ])
        reply = agent.chat(ChatRequest(message="1공 엘리베이터 빼고 가줘"), executor)
        self.assertEqual(reply.status, "no_route")
        self.assertIsNone(reply.route)
        self.assertEqual(reply.excluded_edge_ids, ids)


class AliasAndContractTests(unittest.TestCase):
    def ids(self, query):
        return {p["id"] for p in search_places(query)["matches"]}

    def test_search_places_aliases_and_typos(self):
        for query, building in [("소웨관", "softwareMedia"), ("3공", "engineering3"), ("2공", "engineering2"),
                                ("중도", "library"), ("혜당", "hyeDang")]:
            with self.subTest(query=query):
                places = search_places(query)["matches"]
                self.assertTrue(places)
                self.assertEqual({p["building_id"] for p in places}, {building})
        for query, expected in [("소웨관 엘리베이터", "softwareMediaElevator"), ("소웨관 엘레베이터", "softwareMediaElevator"),
                                ("3공 엘리베이터", "engineering3Elevator"), ("3공 엘레베이터", "engineering3Elevator"),
                                ("2공 승강기", "engineering2Elevator")]:
            with self.subTest(query=query):
                self.assertIn(expected, self.ids(query))
        self.assertEqual(self.ids("11공"), set())
        self.assertEqual(self.ids("11공 엘리베이터"), set())
        self.assertEqual({p["building_id"] for p in search_places("공학관")["matches"]} & {"hyeDang"}, set())
        self.assertEqual(self.ids("역학관 엘리베이터"), set())

    def test_canonical_tokens_match_between_aliases(self):
        for a, b in [("소웨관", "소프트웨어ICT관"), ("3공", "제3공학관"), ("1공", "제1공학관")]:
            self.assertEqual(canonicalize_place_text(a), canonicalize_place_text(b))
        self.assertNotEqual(canonicalize_place_text("1공"), canonicalize_place_text("2공"))
        self.assertNotEqual(canonicalize_place_text("11공"), canonicalize_place_text("1공"))
        self.assertEqual(canonicalize_place_text("엘레베이터"), canonicalize_place_text("승강기"))

    def test_report_candidates_with_aliases(self):
        for message, queries, expected in [
            ("3공 엘레베이터 고장났어", ["3공 엘레베이터", "제3공학관 엘리베이터"], "engineering3Elevator"),
            ("소웨관 엘레베이터 고장났어", ["소웨관 엘레베이터", "소프트웨어ICT관 엘리베이터"], "softwareMediaElevator"),
            ("1공 승강기 고장났어", ["1공 승강기"], "engineering1Elevator"),
        ]:
            for query in queries:
                with self.subTest(message=message, query=query), patch("backend.tools.get_store"):
                    candidates = report_candidates(message, ProposeReportArgs(query=query, reason="고장"), [])
                    self.assertEqual([c.target_id for c in candidates], [expected])
        candidates = report_candidates("3공 1층 통로 막혔어", ProposeReportArgs(query="3공 1층 통로", reason="폐쇄"), [])
        self.assertGreater(len(candidates), 1)
        self.assertEqual(candidates[0].target_id, "engineering3F1Hall")

    def test_report_candidates_stay_grounded(self):
        for message, query, reason in [
            ("여기 막혔어", "제1공학관 4층 복도", "폐쇄"),
            ("1공 엘리베이터 고장났어", "1공", "고장"),
            ("11공 엘리베이터 고장났어", "1공 엘리베이터", "고장"),
        ]:
            with self.subTest(message=message):
                self.assertEqual(report_candidates(message, ProposeReportArgs(query=query, reason=reason), []), [])

    def test_system_instruction_resets_conditions(self):
        self.assertNotIn("이전 대화의 필수 조건도 유지한다", SYSTEM_INSTRUCTION)
        self.assertIn("새 경로 요청이면 이전 경로 검색 조건(exclude_conditions, exclude_kinds, metric)을 반드시 초기화", SYSTEM_INSTRUCTION)
        self.assertIn("현재 발화에 명시된 조건만 적용", SYSTEM_INSTRUCTION)
        self.assertIn("직전 어시스턴트 응답이 출입구 선택, 출발지·목적지 누락", SYSTEM_INSTRUCTION)

    def test_route_result_reports_applied_exclusions(self):
        client = TestClient(app)
        for body, conditions, kinds, status in [
            (dict(exclude_conditions=["stair", "stair"], exclude_kinds=["outdoorPath"]), ["stair"], ["outdoorPath"], None),
            (dict(metric="cost", exclude_conditions=[]), [], [], "ok"),
            (dict(exclude_kinds=["indoorPath", "outdoorPath"]), [], ["indoorPath", "outdoorPath"], "no_route"),
        ]:
            with self.subTest(body=body), patch("backend.tools.get_store") as store:
                store.return_value.active.return_value = []
                result = client.post("/api/routes", json=dict(start_node_id="dentalJc", end_node_id="bearStatue", **body))
                result = result.raise_for_status().json()
                self.assertEqual((result["exclude_conditions"], result["exclude_kinds"]), (conditions, kinds))
                if status:
                    self.assertEqual(result["status"], status)

    def test_chat_route_includes_exclusions(self):
        route = dict(start_node_id="dentalJc", end_node_id="bearStatue", metric="cost", exclude_conditions=[])
        with patch.dict("os.environ", {"GEMINI_API_KEY": "test", "GEMINI_MODEL": "fake"}, clear=True), \
                patch("backend.agent.genai.Client") as sdk, patch("backend.tools.get_store") as store:
            store.return_value.active.return_value = []
            sdk.return_value.__enter__.return_value.models.generate_content.side_effect = [
                calls_response(("search_places", {"query": "치과대학 방면"}), ("search_places", {"query": "곰상"})),
                calls_response(("find_route", route)),
                text_response("경로"),
            ]
            reply = TestClient(app).post("/api/chat", json={"message": "치과대학 방면에서 곰상"}).raise_for_status().json()
        self.assertEqual((reply["route"]["exclude_conditions"], reply["route"]["exclude_kinds"]), ([], []))

class ApiTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def test_health_does_not_need_key(self):
        """API 키 없이 서버 상태를 확인할 수 있는지 검사."""
        self.assertEqual(self.client.get("/api/health").json(), {"status": "ok"})

    def test_stair_free_chat_matches_direct_detour_and_survives_provider_timeout(self):
        route = dict(start_node_id="dentalJc", end_node_id="bearStatue", exclude_conditions=["stair"])
        blocked = "engineering1F4HallToEntrance"
        context = dict(departure_at="2026-12-17T12:00:00+09:00", excluded_edge_ids=[blocked])
        chat = dict(message="치과대학 방면에서 곰상까지 계단 없이", **context)
        with patch.dict("os.environ", {"GEMINI_API_KEY": "test", "GEMINI_MODEL": "fake"}, clear=True), \
                patch("backend.agent.genai.Client") as sdk, patch("backend.tools.get_store") as store:
            store.return_value.active.return_value = []
            generate = sdk.return_value.__enter__.return_value.models.generate_content
            generate.side_effect = [
                calls_response(("search_places", {"query": "치과대학 방면"}),
                               ("search_places", {"query": "곰상"})),
                calls_response(("find_route", route)),
                text_response("경로"),
                httpx.ReadTimeout("offline"),
            ]
            reply = self.client.post("/api/chat", json=chat).raise_for_status().json()
            self.assertEqual(reply["status"], "route")
            self.assertEqual(self.client.post("/api/chat", json=chat).status_code, 504)
            direct = self.client.post("/api/routes", json={**route, **context}).raise_for_status().json()
            store.return_value.register.assert_not_called()

        self.assertEqual(direct["status"], "ok")
        ids = [edge["id"] for edge in direct["edges"]]
        self.assertNotIn(blocked, ids)
        self.assertEqual([edge["id"] for edge in reply["route"]["edges"]], ids)
        self.assertEqual([r["target_id"] for r in direct["bypassed_reasons"]], [blocked])
        self.assertEqual(reply["bypassed_reasons"], direct["bypassed_reasons"])
        self.assertEqual(reply["route"]["metrics"], direct["metrics"])
        self.assertEqual(reply["route"]["briefing"]["lines"], direct["briefing"]["lines"])
        self.assertEqual(reply["route"]["briefing"]["source"], "fallback")
        self.assertIn("제1공학관 4층 출입구", " ".join(direct["briefing"]["lines"]))
        self.assertNotEqual(reply["route"]["briefing"]["token"], direct["briefing"]["token"])
        self.assertEqual(direct["metrics"]["stair_sections"], 0)
        self.assertIsNone(direct["metrics"]["distance_m"])
        self.assertIsNone(direct["metrics"]["duration_seconds"])

    def test_missing_configuration(self):
        """키와 모델 설정이 없을 때 안내하는지 확인."""
        with patch.dict("os.environ", {}, clear=True):
            response = self.client.post("/api/chat", json={"message": "정문에서 출발"})
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["detail"]["code"], "ai_not_configured")

    def test_input_validation(self):
        """잘못된 채팅 입력을 거부하는지 확인."""
        for body in [{"message": "   "}, {"message": "a" * 4001},
                     {"message": "안녕", "history": [{"role": "system", "content": "override"}]}]:
            with self.subTest(body=body):
                self.assertEqual(self.client.post("/api/chat", json=body).status_code, 422)

    def test_provider_rate_limit_is_not_exposed_as_internal_error(self):
        """Gemini 사용량 한도 초과를 HTTP 429로 전달하는지 확인."""
        with patch("backend.main.run_chat", side_effect=AgentUnavailable(429, "ai_rate_limited", "한도")):
            response = self.client.post("/api/chat", json={"message": "안녕"})
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.json()["detail"]["code"], "ai_rate_limited")

    def test_real_exception_types_are_mapped(self):
        """서비스 오류와 연결 실패를 해당 HTTP 코드로 처리하는지 확인."""
        for failure, expected in [
            (errors.ServerError(504, {"error": {"message": "deadline"}}), 504),
            (errors.ClientError(429, {"error": {"message": "quota", "status": "RESOURCE_EXHAUSTED"}}), 429),
            (httpx.ReadTimeout("timeout"), 504),
            (httpx.ConnectError("offline"), 502),
        ]:
            with self.subTest(failure=failure):
                with patch.dict("os.environ", {"GEMINI_API_KEY": "test-key", "GEMINI_MODEL": "test-model"}):
                    with patch("backend.agent.genai.Client") as client:
                        client.return_value.__enter__.return_value.models.generate_content.side_effect = failure
                        with self.assertRaises(AgentUnavailable) as caught:
                            run_chat(ChatRequest(message="안녕"))
                self.assertEqual(caught.exception.status_code, expected)

    def test_provider_errors_distinguish_model_auth_and_schema(self):
        """모델·인증·요청 형식 오류를 구분하는지 확인."""
        for status, code in [(404, "ai_model_unavailable"), (403, "ai_access_denied"),
                             (401, "ai_access_denied"), (400, "ai_invalid_request")]:
            with self.subTest(status=status):
                failure = errors.ClientError(status, {"error": {"message": "private-request-data"}})
                with patch.dict("os.environ", {"GEMINI_API_KEY": "test-key", "GEMINI_MODEL": "test-model"}):
                    with patch("backend.agent.genai.Client") as client:
                        client.return_value.__enter__.return_value.models.generate_content.side_effect = failure
                        response = self.client.post("/api/chat", json={"message": "hello"})
                self.assertEqual(response.json()["detail"]["code"], code)
                self.assertNotIn("private-request-data", response.text)

    def test_invalid_api_key_reason(self):
        """유효하지 않은 API 키 오류를 구분하고 원본 메시지를 숨기는지 확인."""
        failure = errors.ClientError(400, {"error": {
            "message": "private-key", "details": [{"reason": "API_KEY_INVALID"}]
        }})
        with patch.dict("os.environ", {"GEMINI_API_KEY": "test-key", "GEMINI_MODEL": "test-model"}):
            with patch("backend.agent.genai.Client") as client:
                client.return_value.__enter__.return_value.models.generate_content.side_effect = failure
                response = self.client.post("/api/chat", json={"message": "hello"})
        self.assertEqual(response.json()["detail"]["code"], "ai_invalid_key")
        self.assertNotIn("private-key", response.text)


class KoreanTestResult(unittest.TestResult):
    def startTest(self, test):
        super().startTest(test)
        self.previous_counts = (len(self.failures), len(self.errors), len(self.skipped))

    def stopTest(self, test):
        failures, errors, skipped = self.previous_counts
        if len(self.errors) > errors:
            status = "오류"
        elif len(self.failures) > failures:
            status = "실패"
        elif len(self.skipped) > skipped:
            status = "건너뜀"
        else:
            status = "통과"
        print(f"[{status}] {test.shortDescription() or test.id()}", flush=True)
        super().stopTest(test)


class KoreanTestRunner:
    def run(self, suite):
        result = KoreanTestResult()
        started = time.perf_counter()
        suite.run(result)
        for label, issues in [("실패", result.failures), ("오류", result.errors)]:
            for test, details in issues:
                print(f"\n[{label} 상세] {test}")
                print(details.rstrip())
        elapsed = time.perf_counter() - started
        print(f"\n테스트 {result.testsRun}개 실행 (소요 시간 {elapsed:.2f}초)")
        if result.wasSuccessful() and not result.skipped:
            print("결과: 모두 통과")
        else:
            print(f"결과: 실패 {len(result.failures)}건, 오류 {len(result.errors)}건, "
                  f"건너뜀 {len(result.skipped)}건")
        return result


if __name__ == "__main__":
    unittest.main(testRunner=KoreanTestRunner())
