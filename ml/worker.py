from __future__ import annotations

import json
import logging
import os
import threading
import time
import traceback
import urllib.error
import urllib.request
from typing import Any

from platform_pipeline import run_prediction_job, run_training_job

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("ml_worker")

BASE_URL = os.environ.get("ML_PLATFORM_URL", "http://127.0.0.1:2999").rstrip("/")
TOKEN = os.environ.get("ML_INTERNAL_TOKEN", "dev-ml-token")
WORKER_ID = os.environ.get("ML_WORKER_ID", f"worker-{os.getpid()}")
POLL_SECONDS = float(os.environ.get("ML_POLL_SECONDS", "3"))
HEARTBEAT_SECONDS = max(0.2, float(os.environ.get("ML_HEARTBEAT_SECONDS", "10")))


def request_json(
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    *,
    retries: int = 2,
) -> dict[str, Any]:
    """调用平台内部接口。

    瞬时网络错误（连接重置/超时等，非 HTTPError）自动重试：emit/heartbeat 的
    一次网络抖动不该让数小时的训练任务整体失败；各端点也均可安全重放
    （lease 事务化领租、complete 幂等注册、event 至多重播一条）。
    HTTPError（4xx/5xx 业务响应）不重试，原样抛给调用方处理。
    """
    data = json.dumps(body or {}, ensure_ascii=False).encode("utf-8")
    last_exc: Exception | None = None
    for attempt in range(retries + 1):
        req = urllib.request.Request(
            BASE_URL + path,
            data=data,
            method=method,
            headers={"Content-Type": "application/json", "X-ML-Token": TOKEN},
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                raw = response.read()
                return json.loads(raw.decode("utf-8")) if raw else {}
        except urllib.error.HTTPError:
            raise
        except Exception as exc:  # noqa: BLE001 - URLError/timeout/ConnectionError 等瞬时故障
            last_exc = exc
            if attempt < retries:
                time.sleep(min(2.0, 0.5 * (attempt + 1)))
    raise last_exc  # type: ignore[misc]


class JobRuntime:
    def __init__(self, job_id: str):
        self.job_id = job_id
        self.stop = threading.Event()
        self.cancelled = threading.Event()
        self.stage = "starting"
        self.progress = 0.0
        self.thread = threading.Thread(target=self._heartbeat, daemon=True)

    def start(self) -> None:
        self.thread.start()

    def close(self) -> None:
        self.stop.set()
        self.thread.join(timeout=5)

    def _heartbeat(self) -> None:
        while not self.stop.is_set():
            try:
                result = request_json(
                    "POST",
                    f"/api/internal/ml/jobs/{self.job_id}/heartbeat",
                    {"workerId": WORKER_ID, "stage": self.stage, "progress": self.progress},
                )
                if result.get("cancelRequested"):
                    self.cancelled.set()
            except Exception as exc:  # noqa: BLE001
                log.warning("heartbeat failed: %s", exc)
            if self.stop.wait(HEARTBEAT_SECONDS):
                break

    def emit(self, event: dict[str, Any]) -> None:
        if "stage" in event:
            self.stage = str(event["stage"])
        if "progress" in event:
            self.progress = float(event["progress"])
        log.info("[%s] %s", self.job_id, event.get("message", event))
        request_json(
            "POST",
            f"/api/internal/ml/jobs/{self.job_id}/event",
            {"workerId": WORKER_ID, **event},
        )

    def is_cancelled(self) -> bool:
        return self.cancelled.is_set()


def run_job(job: dict[str, Any]) -> None:
    job_id = str(job["id"])
    runtime = JobRuntime(job_id)
    runtime.start()
    try:
        if job.get("kind") == "prediction":
            result = run_prediction_job(job, runtime.emit, runtime.is_cancelled)
        else:
            result = run_training_job(job, runtime.emit, runtime.is_cancelled)
        request_json(
            "POST",
            f"/api/internal/ml/jobs/{job_id}/complete",
            {"workerId": WORKER_ID, "result": result},
        )
    except InterruptedError as exc:
        request_json(
            "POST",
            f"/api/internal/ml/jobs/{job_id}/cancelled",
            {"workerId": WORKER_ID, "error": str(exc)},
        )
    except Exception as exc:  # noqa: BLE001
        log.exception("job %s failed", job_id)
        request_json(
            "POST",
            f"/api/internal/ml/jobs/{job_id}/fail",
            {
                "workerId": WORKER_ID,
                "error": str(exc),
                "traceback": traceback.format_exc(limit=30),
            },
        )
    finally:
        runtime.close()


def main() -> int:
    log.info(
        "ML Worker started: id=%s platform=%s heartbeat=%.1fs",
        WORKER_ID,
        BASE_URL,
        HEARTBEAT_SECONDS,
    )
    while True:
        try:
            leased = request_json("POST", "/api/internal/ml/lease", {"workerId": WORKER_ID})
            job = leased.get("job")
            if job:
                run_job(job)
                continue
        except urllib.error.HTTPError as exc:
            log.error("platform HTTP %s: %s", exc.code, exc.read().decode("utf-8", "replace"))
        except Exception as exc:  # noqa: BLE001
            log.warning("lease failed: %s", exc)
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    raise SystemExit(main())
