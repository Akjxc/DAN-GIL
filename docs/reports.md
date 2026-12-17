# 통제 제보 API와 저장소

## 요청과 응답

`POST /api/reports`는 아래 세 필드만 받는다. `target_type`은 `node` 또는 `edge`이며 해당 종류의 그래프 ID가 필요하다. 사유는 `폐쇄`, `고장`, `공사`, `침수` 중 하나다.

```json
{"target_type":"node","target_id":"engineering1Elevator","reason":"고장"}
```

최초 등록과 활성 기간 중 같은 대상·사유의 재등록은 모두 HTTP 200으로 같은 객체를 반환한다.

```json
{
  "target_type":"node",
  "target_id":"engineering1Elevator",
  "reason":"고장",
  "id":"b88644ab455846068e81ca90f26407a5",
  "reported_at":"2026-12-17T03:00:00Z",
  "expires_at":"2026-12-17T05:00:00Z"
}
```

`GET /api/blocks`는 위 객체의 배열을 반환한다. 성공 시 빈 배열은 활성 제보가 없다는 뜻이다. 개인 제외와 운영시간 통제는 목록에 포함하지 않는다. 제보가 만료되면 다음 조회나 등록 시 삭제된다. 별도 정리 작업은 없다.

서버 UTC 기준으로 등록 후 2시간이 되면 만료된다. 중복은 연장하지 않으며 다른 사유는 독립적으로 만료된다. 제보 기능이 켜져 있으면 직접 탐색과 Gemini 경로 도구가 탐색할 때마다 활성 제보를 조회한다. `departure_at`은 운영시간 판정에만 쓰며 제보 만료를 앞당기지 않는다. 노드 제보는 해당 노드에 연결된 모든 층과 방향을 차단한다.

## 경로 응답의 제보 확인 여부

`POST /api/routes`와 `POST /api/chat` 응답의 최상위 `reports_available`은 이번 탐색에서 활성 제보 조회에 성공했는지 나타낸다. `no_route`에도 같은 필드가 있다. 채팅에 `route` 객체가 있으면 그 안에도 같은 값이 들어간다. 경로를 계산하지 않은 일반 채팅은 `false`다. `true`여도 실제 통행 가능 여부를 보장하지 않는다.

| 실행 상태 | 제보 등록·목록 | 경로 탐색과 채팅 경로 도구 |
| --- | --- | --- |
| 저장소 조회 성공 | 정상 처리 | `reports_available: true` |
| Vercel에서 제보 설정 전부 생략 | 503 | `reports_available: false`와 현장 확인 안내를 반환하며 개인 제외·운영시간은 적용 |
| 저장소 장애 또는 불완전한 설정 | 503 | HTTP 503으로 탐색 중단 |

비활성 상태의 응답 예시에서 나머지 필드는 생략했다.

```json
{"status":"no_route","reports_available":false,"message":"요청한 조건을 만족하는 경로가 없습니다. 실시간 통제 제보를 확인하지 못했습니다. 현장 통행 가능 여부를 확인해 주세요."}
```

| HTTP | 응답 예시 | 의미 |
| --- | --- | --- |
| 400 | `{"detail":{"code":"unknown_target"}}` | 대상 종류와 그래프 ID 불일치 |
| 422 | FastAPI의 `detail` 오류 배열 | 허용되지 않은 사유, 시간 필드 등 |
| 429 | `{"detail":{"code":"report_rate_limited"}}` | 같은 클라이언트 주소에서 최근 60초 동안 유효한 제출 10회 초과. 중복도 포함하며 60초 후 재시도 |
| 503 | `{"detail":{"code":"reports_unavailable","message":"현재 통제 제보를 확인할 수 없습니다."}}` | 저장소 장애 또는 설정 오류. 목록·등록·경로 탐색 모두 실패로 처리 |

## 실행과 배포

- 로컬 단일 프로세스는 설정이 없으면 메모리 DB를 사용한다. 재시작 시 초기화되며 프로세스 사이에 공유되지 않는다. 테스트는 운영 DB 설정이 없는 별도 환경에서 실행한다.
- 배포 시 `DANGIL_ENV=production`, `DANGIL_REPORTS_DB=/var/lib/dangil/reports.sqlite`처럼 영속 디스크의 절대 경로를 지정한다. 서비스 계정 전용 디렉터리에 빈 파일을 **최초 한 번만** 준비하고 파일과 디렉터리에 쓰기 권한을 준다. 첫 접근 시 테이블을 생성한다. 파일 유실 시 자동 재생성하지 않는다.
- 동일 호스트의 모든 백엔드 프로세스가 같은 파일을 사용해야 한다. 예를 들어 `python -m uvicorn backend.main:app --workers 2`로 실행한다. SQLite 쓰기 잠금으로 중복 확인과 제한을 직렬화한다. 잠금 대기 2초 초과도 503이다. 호스트 시계를 동기화하고 신뢰할 수 있는 프록시에서만 실제 클라이언트 주소를 전달한다. 제한용 주소 해시는 다음 요청에서 60초가 지난 항목을 정리한다.
- Vercel API의 `VERCEL=1` 환경에서 `DANGIL_REPORTS_DB`, `DANGIL_REPORTS_URL`, `DANGIL_REPORTS_TOKEN`, `DANGIL_REPORTS_ORIGIN_TOKEN`을 모두 생략하면 제보 기능만 비활성화된다. 빈 문자열은 설정 오류로 취급한다. Vercel 함수의 로컬 SQLite 파일은 지원하지 않는다.
- Vercel에서 제보를 공유하려면 동일한 그래프를 쓰는 별도 영속 호스트에 위 SQLite 백엔드를 실행하고 `DANGIL_REPORTS_ORIGIN_TOKEN`을 서버 전용 비밀값으로 설정한다. 해당 호스트의 등록과 목록 API는 Bearer 인증을 요구한다. 외부에는 필요한 두 API만 HTTPS로 노출한다.
- Vercel API에는 `DANGIL_REPORTS_URL=https://reports.example.org`처럼 경로 없는 별도 원본 주소와 `DANGIL_REPORTS_TOKEN`에 같은 비밀값을 설정한다. 자기 자신의 주소를 지정하지 않는다. 프론트엔드에는 토큰을 전달하지 않는다. 원격 등록 시 주소를 HMAC으로 변환한 `X-Report-Client` 값을 전달해 사용자별 제한을 공유한다. 원격 호출은 리디렉션을 따르지 않고 HTTP 단계별 제한 시간은 3초다. 원본이 429를 반환하면 등록 요청도 429가 된다.
- `/api/health`는 프로세스 확인용이다. 배포 준비 확인에는 `GET /api/blocks`의 200 응답도 검사한다.

## 오프라인 검증

저장소 루트에서 `python -m unittest discover -s tests -p test_reports.py -v`를 실행한다. 테스트는 임시 파일을 공유하는 두 Uvicorn 프로세스를 루프백 임의 포트에 띄운다. 동시에 같은 제보를 제출하고 119분에 계단 없는 우회, 120분에 양쪽 목록과 원래 경로 복구를 검사한다. Vercel 환경을 모의해 제보 비활성화와 원격 조회 실패·복구를 검사한다. 외부 서비스나 실제 Gemini 호출은 사용하지 않는다.
