"""Wire the opt-in queue to the cooperative Desktop executor and Partner poller."""
import asyncio
import json
import logging
from pathlib import Path
import threading

from .generation_nodes.cloud_queue import CloudQueue

CLOUD_LIMIT = 10
_log = logging.getLogger(__name__)


class PartnerRuns:
    """Keep asynchronous Partner polling scoped to the owning prompt."""
    def __init__(self, native_interrupt, partner_interrupt):
        self.native_interrupt = native_interrupt
        self.partner_interrupt = partner_interrupt
        self.executor = None
        self.draining = {}

    def bind_executor(self, executor):
        execute = executor.execute_async
        failure = executor.handle_execution_error

        def report(run, prompt, outputs, executed, error, ex):
            if run.interrupted and isinstance(ex, self.partner_interrupt):
                ex = self.native_interrupt()
            return failure(run, prompt, outputs, executed, error, ex)

        async def execute_and_drain(*args, **kwargs):
            run = await execute(*args, **kwargs)
            # The native executor stops at the first failed node. Sibling API
            # tasks can still be active. Keep this prompt's slots until they end.
            pending = [t for results in run.pending_async_nodes.values() for t in results
                       if isinstance(t, asyncio.Task) and not t.done()]
            if pending:
                self.draining[run.prompt_id] = run
                try:
                    await asyncio.gather(*pending, return_exceptions=True)
                finally:
                    self.draining.pop(run.prompt_id, None)
            return run

        executor.handle_execution_error = report
        executor.execute_async = execute_and_drain
        self.executor = executor
        return self.interrupt

    def interrupt(self, prompt_id=None):
        # A failed native run has already left executor.runs, but its siblings
        # may still be polling. Forward the same scope to both sets of runs.
        self.executor.interrupt(prompt_id)
        for run in tuple(self.draining.values()):
            if prompt_id is None or run.prompt_id == prompt_id:
                run.interrupted = True

    def interrupted(self, prompt_id, fallback):
        # The host records per-run interrupts, but its Partner HTTP poller checks
        # only the global flag of whichever prompt currently owns the CPU turn.
        executor = self.executor
        draining = self.draining.get(prompt_id)
        if draining is not None:
            return draining.interrupted
        if prompt_id is not None and executor is not None:
            for run in getattr(executor, 'runs', ()):
                if run.prompt_id == prompt_id:
                    return run.interrupted or (executor.turn_holder is run and fallback())
        return fallback()


def install_cloud_queue(server, resources, user_directory):
    """Leave other hosts untouched. No additional worker, graph store or HTTP client."""
    path = Path(user_directory) / 'daelab' / 'cloud-concurrency.json'
    if not path.is_file() or getattr(server, '_daelab_cloud_queue', None) is not None:
        return
    try:
        config = json.loads(path.read_text(encoding='utf-8-sig'))
        if (not isinstance(config, dict) or type(config.get('version')) is not int
                or config.get('version') != 1 or config.get('enabled') is not True):
            return
        from comfy.cli_args import args
        from comfy.model_management import InterruptProcessingException
        from comfy_api_nodes.util.common_exceptions import ProcessingInterrupted
        from comfy_execution.utils import current_prompt_id
        from comfy_api_nodes.util import _helpers
        from execution import PromptExecutor
        from .comfy_video import _submission_auth
        q = server.prompt_queue
        if (getattr(args, 'max_concurrent_workflows', None) != 1
                or not all(callable(getattr(q, key, None)) for key in
                           ('on_change', 'get', 'task_done', 'interrupt_prompt', 'interrupt_if_running'))
                or not isinstance(q.mutex, type(threading.RLock()))
                or not isinstance(q.queue, list) or not isinstance(q.currently_running, dict)
                or not all(callable(getattr(PromptExecutor, key, None)) for key in
                           ('wait_for_start', 'acquire_turn', 'interrupt', 'execute_async', 'handle_execution_error'))):
            raise ValueError('unsupported native cooperative queue or conflicting workflow limit')
        original = _helpers.processing_interrupted
    except (ImportError, AttributeError, OSError, ValueError) as exc:
        _log.warning('Studio cloud concurrency disabled (%s)', type(exc).__name__)
        return
    resources.share_cloud_queue(CLOUD_LIMIT, lambda: q.on_change())
    runs = PartnerRuns(InterruptProcessingException, ProcessingInterrupted)
    policy = CloudQueue(server, resources, bind_executor=runs.bind_executor)
    q.get = policy.get
    q.task_done = policy.task_done
    # Independent Studio text calls run on the HTTP loop. Their own service
    # controls cancellation, never the global interrupt of a native GPU turn.
    def interrupted():
        prompt_id = current_prompt_id.get()
        if prompt_id is None and _submission_auth.get():
            return False
        return runs.interrupted(prompt_id, original)

    _helpers.processing_interrupted = interrupted
    server._daelab_cloud_queue = policy
    # Reserve room for the single local workflow even at full cloud load.
    args.max_concurrent_workflows = CLOUD_LIMIT + 1
    _log.info('DAELab native queue enabled with %s shared cloud slots and one local workflow', CLOUD_LIMIT)
