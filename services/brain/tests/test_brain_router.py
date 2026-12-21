"""Router: free first, paid within the owner budget. Fake clients, in-memory budget, fake clock."""

import logging
from datetime import date

import pytest
from tubelore_brain.llm import LLMDelta, RateLimited, ToolTurn
from tubelore_brain.router import Router, TokenWindow
from tubelore_core.config import Settings

FREE, PAID = "groq/free", "openai/paid-unknown"
MSG = [{"role": "user", "content": "hello"}]
# Unknown to LiteLLM's cost map, so the env prices (0.40 / 1.60 per Mtok) apply: an estimate of
# 1000 input + 800 output tokens costs 0.00168 USD.
ESTIMATE = 0.00168


class Script:
    """Fake LLM client: each call pops the next action (list of parts, or an exception)."""

    def __init__(self, *actions):
        self.actions, self.calls = list(actions), []

    def _next(self, model):
        self.calls.append(model)
        action = self.actions.pop(0) if self.actions else ["ok"]
        if isinstance(action, Exception):
            raise action
        return action

    async def stream(self, *, model, messages, max_tokens=None, temperature=None):
        action = self._next(model)
        for part in action:
            if isinstance(part, Exception):
                raise part
            yield part if isinstance(part, LLMDelta) else LLMDelta(text=part)

    async def complete(self, *, model, messages, max_tokens=None):
        return "".join(self._next(model))

    async def complete_with_tools(self, *, model, messages, tools, max_tokens=None):
        action = self._next(model)
        return action[0] if action and isinstance(action[0], ToolTurn) else ToolTurn(text="t")


class FakeBudget:
    def __init__(self, owners=None):
        self.spent = 0.0
        self.slots: dict[str, int] = {}
        self.owners = owners if owners is not None else {}
        self.reserved = []

    async def owner_of(self, workspace_id):
        return self.owners.get(workspace_id, "u1")

    async def spent_this_month(self):
        return self.spent

    async def reserve(self, usd, limit):
        if self.spent + usd > limit:
            return None
        self.spent += usd
        self.reserved.append(usd)
        return date(2026, 12, 1)

    async def adjust(self, month, delta):
        self.spent += delta

    async def reserve_slot(self, owner, cap):
        if self.slots.get(owner, 0) >= cap:
            return None
        self.slots[owner] = self.slots.get(owner, 0) + 1
        return date(2026, 12, 21)

    async def release_slot(self, owner, day):
        self.slots[owner] -= 1

    async def slot_open(self, owner, cap):
        return self.slots.get(owner, 0) < cap


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def make(free=None, paid=None, *, budget=None, tokens=1000, window=None, sleeps=None, **cfg):
    cfg = {"owner_llm_monthly_usd": 1.0, "free_llm_input_tpm": 7000, **cfg}
    settings = Settings(_env_file=None, paid_llm_model=PAID, **cfg)
    free = free or Script()
    paid = paid or Script()
    sleeps = sleeps if sleeps is not None else []

    async def sleep(s):
        sleeps.append(s)

    router = Router(
        free=free,
        paid=paid,
        free_model=FREE,
        paid_model=PAID,
        settings=settings,
        budget=budget or FakeBudget(),
        window=window or TokenWindow(),
        workspace_id="w1",
        count_tokens=lambda messages: tokens,
        sleep=sleep,
    )
    return router, free, paid


async def run_stream(router, **kw):
    return "".join([d.text async for d in router.stream(model="ignored", messages=MSG, **kw)])


async def test_fits_goes_free_and_ignores_the_callers_model():
    router, free, paid = make()
    assert await run_stream(router) == "ok"
    assert (free.calls, paid.calls) == ([FREE], [])


async def test_over_window_goes_paid_after_free_tokens_were_spent():
    window = TokenWindow()
    router, free, paid = make(tokens=5000, window=window)
    await run_stream(router)  # fits: 5000 <= 7000
    await run_stream(router)  # 5000 > 7000 - 5000 -> paid
    assert (free.calls, paid.calls) == ([FREE], [PAID])


async def test_window_slides_after_60_seconds():
    clock = Clock()
    window = TokenWindow(clock=clock)
    router, free, paid = make(tokens=5000, window=window)
    await run_stream(router)
    clock.now += 61
    await run_stream(router)
    assert (free.calls, paid.calls) == ([FREE, FREE], [])


async def test_window_is_shared_by_routers_using_it():
    window = TokenWindow()
    first, free, _ = make(tokens=5000, window=window)
    second, free2, paid2 = make(tokens=5000, window=window)
    await run_stream(first)
    await run_stream(second)
    assert (free2.calls, paid2.calls) == ([], [PAID])


async def test_tpm_zero_means_always_free_first():
    router, free, paid = make(tokens=50_000, free_llm_input_tpm=0)
    await run_stream(router)
    assert (free.calls, paid.calls) == ([FREE], [])


async def test_free_rate_limited_falls_back_to_paid():
    router, free, paid = make(free=Script(RateLimited("429")), paid=Script(["paid ok"]))
    assert await run_stream(router) == "paid ok"
    assert (free.calls, paid.calls) == ([FREE], [PAID])


async def test_free_429_without_budget_retries_free_once_after_retry_after():
    sleeps = []
    free = Script(RateLimited("429", retry_after=5), ["later"])
    router, free, paid = make(free=free, sleeps=sleeps, owner_llm_monthly_usd=0)
    assert await run_stream(router) == "later"
    assert (sleeps, free.calls, paid.calls) == ([5], [FREE, FREE], [])


async def test_retry_after_over_20_seconds_raises_without_sleeping():
    sleeps = []
    router, free, _ = make(
        free=Script(RateLimited("429", retry_after=30)), sleeps=sleeps, owner_llm_monthly_usd=0
    )
    with pytest.raises(RateLimited):
        await run_stream(router)
    assert (sleeps, free.calls) == ([], [FREE])


@pytest.mark.parametrize(
    ("retry_after", "slept", "retried"),
    [(20, [20], True), (20.5, [], False), (None, [], False)],
)
async def test_retry_after_bound_without_a_paid_route(retry_after, slept, retried):
    sleeps = []
    script = [RateLimited("429", retry_after=retry_after)]
    if retried:
        script.append(["later"])
    router, free, paid = make(free=Script(*script), sleeps=sleeps, owner_llm_monthly_usd=0)
    if retried:
        assert await run_stream(router) == "later"
    else:
        with pytest.raises(RateLimited):
            await run_stream(router)
    assert sleeps == slept
    assert free.calls == [FREE] * (2 if retried else 1)
    assert paid.calls == []


async def test_second_429_after_the_retry_raises():
    sleeps = []
    free = Script(RateLimited("a", retry_after=20), RateLimited("b", retry_after=1))
    router, free, paid = make(free=free, sleeps=sleeps, owner_llm_monthly_usd=0)
    with pytest.raises(RateLimited, match="b"):
        await run_stream(router)
    assert (sleeps, free.calls, paid.calls) == ([20], [FREE, FREE], [])


async def test_unknown_retry_after_raises():
    router, free, _ = make(free=Script(RateLimited("429")), owner_llm_monthly_usd=0)
    with pytest.raises(RateLimited):
        await run_stream(router)
    assert free.calls == [FREE]


async def test_retry_on_free_happens_only_once():
    sleeps = []
    free = Script(RateLimited("a", retry_after=2), RateLimited("b", retry_after=2))
    router, free, _ = make(free=free, sleeps=sleeps, owner_llm_monthly_usd=0)
    with pytest.raises(RateLimited, match="b"):
        await run_stream(router)
    assert (sleeps, free.calls) == ([2], [FREE, FREE])


async def test_paid_failure_raises_and_free_is_not_retried():
    router, free, paid = make(
        free=Script(RateLimited("429")), paid=Script(RuntimeError("paid down"))
    )
    with pytest.raises(RuntimeError, match="paid down"):
        await run_stream(router)
    assert (free.calls, paid.calls) == ([FREE], [PAID])


async def test_rate_limited_paid_call_does_not_go_back_to_free():
    router, free, paid = make(tokens=50_000, paid=Script(RateLimited("429", retry_after=1)))
    with pytest.raises(RateLimited):
        await run_stream(router)
    assert (free.calls, paid.calls) == ([], [PAID])


async def test_rate_limit_after_first_token_does_not_switch_mid_stream():
    router, free, paid = make(free=Script(["partial ", RateLimited("429")]))
    got = []
    with pytest.raises(RateLimited):
        async for d in router.stream(model="x", messages=MSG):
            got.append(d.text)
    assert (got, paid.calls) == (["partial "], [])


async def test_over_window_without_paid_budget_still_tries_free():
    router, free, paid = make(tokens=50_000, owner_llm_monthly_usd=0)
    assert await run_stream(router) == "ok"
    assert (free.calls, paid.calls) == ([FREE], [])


async def test_no_paid_model_never_routes_paid():
    router, free, paid = make(tokens=50_000)
    router.paid_model = ""
    await run_stream(router)
    assert (free.calls, paid.calls) == ([FREE], [])


async def test_complete_and_complete_with_tools_are_routed_too():
    router, free, paid = make(free=Script(RateLimited("429")), paid=Script(["paid text"]))
    assert await router.complete(model="x", messages=MSG) == "paid text"
    assert paid.calls == [PAID]
    router, free, paid = make(tokens=50_000, paid=Script([ToolTurn(text="from paid")]))
    turn = await router.complete_with_tools(model="x", messages=MSG, tools=[])
    assert (turn.text, free.calls, paid.calls) == ("from paid", [], [PAID])


def test_complete_with_tools_exists_only_when_the_free_client_has_it():
    class Plain:
        async def stream(self, **kw):
            yield LLMDelta(text="x")

    router, *_ = make(free=Plain())
    assert not hasattr(router, "complete_with_tools")
    router, *_ = make()
    assert hasattr(router, "complete_with_tools")


async def test_route_log_line(caplog):
    caplog.set_level(logging.INFO, logger="tubelore_brain.router")
    router, *_ = make(tokens=1234)
    await run_stream(router)
    router, *_ = make(tokens=50_000)
    await run_stream(router)
    router, *_ = make(free=Script(RateLimited("429")))
    await run_stream(router)
    router, *_ = make(tokens=50_000, owner_llm_monthly_usd=0)
    await run_stream(router)
    lines = [r.getMessage() for r in caplog.records if r.getMessage().startswith("llm route=")]
    assert lines == [
        f"llm route=free model={FREE} est_in=1234 reason=fits",
        f"llm route=paid model={PAID} est_in=50000 reason=over_tpm",
        f"llm route=free model={FREE} est_in=1000 reason=fits",
        f"llm route=paid model={PAID} est_in=1000 reason=rate_limited",
        f"llm route=free model={FREE} est_in=50000 reason=no_budget",
    ]


# --- monthly budget --------------------------------------------------------------------------


async def test_paid_call_reserves_the_estimate_and_reconciles_to_actual_usage():
    budget = FakeBudget()
    usage = LLMDelta(usage={"prompt_tokens": 2000, "completion_tokens": 100})
    router, *_ = make(tokens=50_000, paid=Script(["x", usage]), budget=budget)
    await run_stream(router, max_tokens=800)
    assert budget.reserved == [pytest.approx(50_000 * 0.4e-6 + 800 * 1.6e-6)]
    assert budget.spent == pytest.approx(2000 * 0.4e-6 + 100 * 1.6e-6)


async def test_estimate_defaults_to_800_output_tokens_without_max_tokens():
    budget = FakeBudget()
    router, *_ = make(tokens=1000, free_llm_input_tpm=1, budget=budget)
    await run_stream(router)
    assert budget.reserved == [pytest.approx(ESTIMATE)]


async def test_paid_usage_missing_keeps_the_estimate():
    budget = FakeBudget()
    router, *_ = make(tokens=1000, free_llm_input_tpm=1, budget=budget)
    await run_stream(router)
    assert budget.spent == pytest.approx(ESTIMATE)


async def test_litellm_cost_map_is_used_for_known_models(monkeypatch):
    budget = FakeBudget()
    router, *_ = make(tokens=1000, free_llm_input_tpm=1, budget=budget)
    router.paid_model = "openai/gpt-4.1-mini"
    router.paid = Script([LLMDelta(usage={"prompt_tokens": 1000, "completion_tokens": 1000})])
    await run_stream(router)
    # gpt-4.1-mini: $0.40 / $1.60 per Mtok in LiteLLM's map -> 0.002 for 1000 + 1000
    assert budget.spent == pytest.approx(0.002)


async def test_failed_paid_call_releases_its_reservation():
    budget = FakeBudget()
    router, *_ = make(tokens=50_000, paid=Script(RuntimeError("x")), budget=budget)
    with pytest.raises(RuntimeError):
        await run_stream(router)
    assert budget.spent == pytest.approx(0)


async def test_estimate_over_remaining_budget_is_not_paid():
    budget = FakeBudget()
    budget.spent = 1.0 - 0.001  # less than one estimate left
    router, free, paid = make(tokens=1000, free_llm_input_tpm=1, budget=budget)
    await run_stream(router)
    assert (free.calls, paid.calls) == ([FREE], [])


async def test_monthly_limit_zero_never_pays_and_never_touches_the_budget():
    budget = FakeBudget()
    router, free, paid = make(tokens=50_000, owner_llm_monthly_usd=0, budget=budget)
    await run_stream(router)
    assert (paid.calls, budget.reserved, budget.slots) == ([], [], {})


# --- per-user daily cap ------------------------------------------------------------------------


async def test_several_paid_calls_in_one_answer_use_one_slot():
    budget = FakeBudget()
    router, free, paid = make(tokens=50_000, budget=budget)
    for _ in range(3):
        await run_stream(router)
    assert (len(paid.calls), budget.slots) == (3, {"u1": 1})


async def test_cap_counts_answers_and_blocks_the_next_one():
    budget = FakeBudget()
    used = []
    for _ in range(3):
        router, free, paid = make(tokens=50_000, budget=budget, owner_llm_user_daily_paid_answers=2)
        await run_stream(router)
        used.append((len(free.calls), len(paid.calls)))
    assert used == [(0, 1), (0, 1), (1, 0)]
    assert budget.slots == {"u1": 2}


async def test_cap_reached_logs_user_cap(caplog):
    caplog.set_level(logging.INFO, logger="tubelore_brain.router")
    budget = FakeBudget()
    budget.slots["u1"] = 5
    router, *_ = make(tokens=50_000, budget=budget)
    await run_stream(router)
    assert "reason=user_cap" in caplog.text


async def test_other_users_are_unaffected_by_a_full_cap():
    budget = FakeBudget(owners={"w1": "u1"})
    budget.slots["u2"] = 5
    router, free, paid = make(tokens=50_000, budget=budget)
    await run_stream(router)
    assert len(paid.calls) == 1


async def test_cap_zero_is_unlimited_and_takes_no_slot():
    budget = FakeBudget()
    budget.slots["u1"] = 99
    router, free, paid = make(tokens=50_000, budget=budget, owner_llm_user_daily_paid_answers=0)
    await run_stream(router)
    assert (len(paid.calls), budget.slots) == (1, {"u1": 99})


async def test_slot_is_released_when_the_monthly_budget_refuses():
    budget = FakeBudget()
    budget.spent = 1.0
    router, free, paid = make(tokens=50_000, budget=budget)
    await run_stream(router)
    assert (paid.calls, budget.slots) == ([], {"u1": 0})


async def test_workspace_without_owner_is_paid_only_when_there_is_no_user_cap():
    budget = FakeBudget(owners={"w1": None})
    router, free, paid = make(tokens=50_000, budget=budget)
    await run_stream(router)
    assert paid.calls == []
    router, free, paid = make(tokens=50_000, budget=budget, owner_llm_user_daily_paid_answers=0)
    await run_stream(router)
    assert len(paid.calls) == 1


# --- deep_reduced ------------------------------------------------------------------------------


async def test_deep_reduced_conditions():
    router, *_ = make()
    assert await router.deep_reduced() is False
    router, *_ = make(owner_llm_monthly_usd=0)
    assert await router.deep_reduced() is True
    router, *_ = make()
    router.paid_model = ""
    assert await router.deep_reduced() is True
    budget = FakeBudget()
    budget.spent = 1.0
    router, *_ = make(budget=budget)
    assert await router.deep_reduced() is True
    budget = FakeBudget()
    budget.slots["u1"] = 5
    router, *_ = make(budget=budget)
    assert await router.deep_reduced() is True
    assert budget.slots == {"u1": 5} and budget.reserved == []  # checked without reserving
