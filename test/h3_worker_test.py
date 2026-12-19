import concurrent.futures
import importlib.util
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

ROOT_REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SERVER_PY = os.path.join(ROOT_REPO, "deploy", "h3-worker", "server.py")


def load_h3_module(tmp_root):
    os.environ["H3_ROOT"] = tmp_root
    os.environ["H3_PORT"] = "0"
    os.environ["H3_KEY"] = ""
    spec = importlib.util.spec_from_file_location(f"h3_server_{os.path.basename(tmp_root)}", SERVER_PY)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def http_json(url, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


class H3WorkerPersistenceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="h3-worker-test-")
        self.mod = load_h3_module(self.tmp.name)
        # Stub ComfyUI free call so no network call is ever made
        self.mod.comfy_post = lambda *a, **k: {}
        self.mod.comfy_up = lambda: False
        self.mod.free_gb = lambda: 64.0

    def tearDown(self):
        self.tmp.cleanup()

    def test_concurrent_http_submit_and_worker_persistence(self):
        mod = self.mod

        def fake_run(tid):
            mod.set_task(tid, status="running", message="fake-gpu")
            time.sleep(0.01)
            done_file = os.path.join(mod.ROOT, "done", f"{tid}.mp4")
            with open(done_file, "wb") as f:
                f.write(b"fake-mp4")
            mod.set_task(tid, status="succeeded", finished=time.time(), message="ok")

        mod.run = fake_run

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), mod.H)
        port = httpd.server_address[1]
        base = f"http://127.0.0.1:{port}"
        srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        srv_thread.start()
        worker_thread = threading.Thread(target=mod.worker, daemon=True)
        worker_thread.start()

        try:
            n_tasks = 24

            def submit_one(i):
                code, j = http_json(
                    f"{base}/v2/video_generation",
                    {
                        "model": "MiniMax-H3-Turbo",
                        "content": [{"type": "text", "text": f"concurrent task {i}"}],
                        "duration": 5,
                        "ratio": "9:16",
                    },
                )
                self.assertEqual(code, 200)
                return j["task_id"]

            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
                task_ids = list(ex.map(submit_one, range(n_tasks)))

            self.assertEqual(len(set(task_ids)), n_tasks)

            # 等待所有任务完成
            deadline = time.time() + 15
            while time.time() < deadline:
                with mod.LOCK:
                    done_count = sum(1 for tid in task_ids if mod.TASKS.get(tid, {}).get("status") == "succeeded")
                if done_count == n_tasks:
                    break
                time.sleep(0.05)

            self.assertEqual(done_count, n_tasks, f"期望 {n_tasks} 个任务全部完成，实际 {done_count}")

            # 校验磁盘 tasks.json 完整性与全部 taskId 存在
            with open(mod.TASKS_FILE, "r", encoding="utf-8") as f:
                persisted = json.load(f)
            for tid in task_ids:
                self.assertIn(tid, persisted, f"tasks.json 丢失 taskId {tid}")
                self.assertEqual(persisted[tid]["status"], "succeeded")
                code, qj = http_json(f"{base}/v2/query/video_generation/{tid}")
                self.assertEqual(code, 200)
                self.assertEqual(qj["task"]["status"], "succeeded")
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_save_tasks_exception_does_not_kill_worker(self):
        mod = self.mod
        real_replace = os.replace
        fail_once = {"remaining": 2}

        def flaky_replace(src, dst):
            if fail_once["remaining"] > 0 and dst == mod.TASKS_FILE:
                fail_once["remaining"] -= 1
                raise OSError("simulated disk replace failure")
            return real_replace(src, dst)

        def fake_run(tid):
            mod.set_task(tid, status="running", message="fake-gpu")
            if tid == "t_fail":
                raise RuntimeError("simulated task error")
            mod.set_task(tid, status="succeeded", finished=time.time(), message="ok")

        mod.run = fake_run
        worker_thread = threading.Thread(target=mod.worker, daemon=True)
        worker_thread.start()

        os.replace = flaky_replace
        try:
            with mod.LOCK:
                for tid in ("t_fail", "t_after"):
                    mod.TASKS[tid] = {
                        "id": tid,
                        "status": "queued",
                        "error": None,
                        "created": time.time(),
                        "finished": None,
                        "model": "MiniMax-H3",
                        "progress": None,
                        "message": "排队中",
                    }
            mod.Q.put("t_fail")
            mod.Q.put("t_after")

            deadline = time.time() + 5
            while time.time() < deadline:
                with mod.LOCK:
                    st1 = mod.TASKS["t_fail"]["status"]
                    st2 = mod.TASKS["t_after"]["status"]
                if st1 == "failed" and st2 == "succeeded":
                    break
                time.sleep(0.05)

            self.assertTrue(worker_thread.is_alive(), "save_tasks 写异常绝不能杀死 worker 线程")
            with mod.LOCK:
                self.assertEqual(mod.TASKS["t_fail"]["status"], "failed")
                self.assertEqual(mod.TASKS["t_after"]["status"], "succeeded", "后续任务不能永远卡在 queued")
        finally:
            os.replace = real_replace

    def test_restart_marks_unfinished_tasks_failed(self):
        mod = self.mod
        with open(mod.TASKS_FILE, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "t_q": {"status": "queued", "error": None, "created": 1, "finished": None, "model": "MiniMax-H3", "message": "排队中"},
                    "t_r": {"status": "running", "error": None, "created": 1, "finished": None, "model": "MiniMax-H3", "message": "生成中"},
                    "t_ok": {"status": "succeeded", "error": None, "created": 1, "finished": 2, "model": "MiniMax-H3", "message": "ok"},
                },
                f,
            )
        mod.TASKS.clear()
        mod.load_tasks()
        self.assertEqual(mod.TASKS["t_q"]["status"], "failed")
        self.assertEqual(mod.TASKS["t_r"]["status"], "failed")
        self.assertEqual(mod.TASKS["t_ok"]["status"], "succeeded")

    def _always_fail_replace(self):
        mod = self.mod
        real_replace = os.replace

        def bad_replace(src, dst):
            if dst == mod.TASKS_FILE:
                raise OSError("simulated persistent disk failure")
            return real_replace(src, dst)

        os.replace = bad_replace
        return real_replace

    def test_submit_returns_500_when_persist_keeps_failing(self):
        mod = self.mod
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), mod.H)
        base = f"http://127.0.0.1:{httpd.server_address[1]}"
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        real_replace = self._always_fail_replace()
        try:
            with self.assertRaises(urllib.error.HTTPError) as cm:
                http_json(f"{base}/v2/video_generation", {"model": "MiniMax-H3", "content": [{"type": "text", "text": "x"}], "duration": 5})
            self.assertEqual(cm.exception.code, 500, "持续写失败时提交不能返回 200")
            with mod.LOCK:
                self.assertEqual(len(mod.TASKS), 0, "没受理的任务不能留在内存里")
            self.assertTrue(mod.Q.empty(), "没受理的任务不能入队")
            self.assertEqual(os.listdir(os.path.join(mod.ROOT, "tasks")), [], "没受理的任务素材要清掉")
        finally:
            os.replace = real_replace
            httpd.shutdown()
            httpd.server_close()

    def test_succeeded_persist_keeps_failing_is_logged_retried_and_recoverable(self):
        mod = self.mod

        def fake_run(tid):
            mod.set_task(tid, status="running", message="fake-gpu")
            with open(os.path.join(mod.ROOT, "done", f"{tid}.mp4"), "wb") as f:
                f.write(b"fake-mp4")
            mod.finish_task(tid, time.time())

        mod.run = fake_run
        with mod.LOCK:
            for tid in ("t_a", "t_b"):
                mod.TASKS[tid] = {"id": tid, "status": "queued", "error": None, "created": time.time(), "finished": None,
                                  "model": "MiniMax-H3", "progress": None, "message": "排队中"}
        mod.save_tasks(strict=True)
        worker_thread = threading.Thread(target=mod.worker, daemon=True)
        worker_thread.start()

        real_replace = self._always_fail_replace()
        try:
            mod.Q.put("t_a")
            mod.Q.put("t_b")
            deadline = time.time() + 5
            while time.time() < deadline:
                with mod.LOCK:
                    if all(mod.TASKS[t]["status"] == "succeeded" for t in ("t_a", "t_b")):
                        break
                time.sleep(0.05)
            self.assertTrue(worker_thread.is_alive(), "持续写失败不能杀死 worker 线程")
            with mod.LOCK:
                for t in ("t_a", "t_b"):
                    self.assertEqual(mod.TASKS[t]["status"], "succeeded", "成片已生成，不能因为写盘失败改报失败")
                    self.assertIn("重试", mod.TASKS[t]["message"], "写盘失败要在任务信息里说明")
            self.assertTrue(mod.DIRTY.is_set(), "写盘失败后要留待重试标记")
            with open(os.path.join(mod.ROOT, "server.log"), encoding="utf-8") as f:
                self.assertIn("persist_succeeded_failed", f.read(), "写盘失败不能静默吞掉")
            with open(mod.TASKS_FILE, encoding="utf-8") as f:
                self.assertEqual(json.load(f)["t_a"]["status"], "queued", "磁盘上还是旧状态")
            self.assertFalse(mod.flush_dirty(), "磁盘还坏着时重试应当失败")

            # 磁盘一直没恢复就重启：按 done/ 里的成片恢复成完成，而不是标失败
            os.replace = real_replace
            mod.TASKS.clear()
            mod.load_tasks()
            self.assertEqual(mod.TASKS["t_a"]["status"], "succeeded")
            self.assertEqual(mod.TASKS["t_b"]["status"], "succeeded")
            with open(mod.TASKS_FILE, encoding="utf-8") as f:
                self.assertEqual(json.load(f)["t_b"]["status"], "succeeded")
        finally:
            os.replace = real_replace

    def test_dirty_state_is_flushed_after_disk_recovers(self):
        mod = self.mod
        with mod.LOCK:
            mod.TASKS["t_x"] = {"id": "t_x", "status": "running", "error": None, "created": 1, "finished": None,
                                "model": "MiniMax-H3", "progress": None, "message": ""}
        real_replace = self._always_fail_replace()
        try:
            mod.set_task("t_x", status="failed", error="boom")
            self.assertTrue(mod.DIRTY.is_set())
        finally:
            os.replace = real_replace
        self.assertTrue(mod.flush_dirty(), "磁盘恢复后重试应写入成功")
        self.assertFalse(mod.DIRTY.is_set())
        with open(mod.TASKS_FILE, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["t_x"]["status"], "failed")


if __name__ == "__main__":
    unittest.main(verbosity=2)
