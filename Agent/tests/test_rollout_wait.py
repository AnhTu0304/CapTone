import types
from unittest.mock import AsyncMock, MagicMock

import pytest

import selfheal_agent.main as agent_main
from selfheal_agent.config import AgentConfig
from selfheal_agent.main import AgentService
from selfheal_agent.telemetry.schemas import (
    ActionResultMessage,
    ExecuteActionData,
    ExecuteActionPayload,
)


def _make_agent() -> AgentService:
    config = AgentConfig(
        AGENT_SERVER_URL="ws://localhost:5000/agent/ws",
        AGENT_HTTP_URL="http://localhost:5000",
        AGENT_TOKEN="test-token-123",
        ENABLE_HEALING_ACTIONS=True,
    )
    agent = AgentService(config)
    agent.apps_v1 = MagicMock()
    agent.core_v1 = MagicMock()
    agent.networking_v1 = MagicMock()
    return agent


def _make_deployment_state(
    name: str,
    namespace: str,
    generation: int,
    observed_generation: int,
    desired: int,
    updated: int,
    ready: int,
    available: int,
    total_replicas: int,
    version: str = "v1.2.1-faulty",
):
    return types.SimpleNamespace(
        metadata=types.SimpleNamespace(
            name=name,
            namespace=namespace,
            generation=generation,
            labels={"app": name},
            annotations={"deployment.kubernetes.io/revision": "5"},
        ),
        spec=types.SimpleNamespace(
            replicas=desired,
            selector=types.SimpleNamespace(match_labels={"app": name}),
        ),
        status=types.SimpleNamespace(
            observed_generation=observed_generation,
            updated_replicas=updated,
            ready_replicas=ready,
            available_replicas=available,
            replicas=total_replicas,
        ),
    )


@pytest.mark.asyncio
async def test_rollback_waits_for_deployment_rollout_settled(monkeypatch):
    agent = _make_agent()
    monkeypatch.setattr(agent_main.time, "sleep", lambda _sec: None)

    rs_old = types.SimpleNamespace(
        metadata=types.SimpleNamespace(
            name="ecommerce-store-app-v1",
            owner_references=[types.SimpleNamespace(kind="Deployment", name="ecommerce-store-app")],
            annotations={"deployment.kubernetes.io/revision": "4"},
        ),
        spec=types.SimpleNamespace(
            template=types.SimpleNamespace(
                metadata=types.SimpleNamespace(annotations={"app.kubernetes.io/version": "v1.2.0-stable"})
            )
        ),
    )
    agent.apps_v1.list_namespaced_replica_set.return_value = types.SimpleNamespace(items=[rs_old])
    agent.core_v1.list_namespaced_pod.return_value = types.SimpleNamespace(items=[])

    # Poll 1: controller has not observed new generation yet
    # Poll 2: new pods ready, old faulty pod still terminating (replicas=3 > desired=2)
    # Poll 3: rollout fully settled (replicas=2 == desired=2)
    states = [
        _make_deployment_state("ecommerce-store-app", "test-lab", 6, 6, 2, 2, 2, 2, 2),  # initial read before patch
        _make_deployment_state("ecommerce-store-app", "test-lab", 7, 6, 2, 0, 1, 1, 3),  # poll 1
        _make_deployment_state("ecommerce-store-app", "test-lab", 7, 7, 2, 2, 2, 2, 3),  # poll 2
        _make_deployment_state("ecommerce-store-app", "test-lab", 7, 7, 2, 2, 2, 2, 2),  # poll 3 (settled)
    ]
    agent.apps_v1.read_namespaced_deployment.side_effect = states

    captured = {}

    async def capture_send(msg):
        if isinstance(msg, ActionResultMessage):
            captured["data"] = msg.data.model_dump()

    agent.ws_client.send = AsyncMock(side_effect=capture_send)

    payload = ExecuteActionPayload(
        type="execute_action",
        data=ExecuteActionData(
            action_id="act-rb-wait-1",
            action_type="ROLLBACK_DEPLOYMENT",
            target_name="ecommerce-store-app",
            namespace="test-lab",
            params={},
        ),
    )
    await agent._handle_incoming_ws_message(payload)

    agent.apps_v1.patch_namespaced_deployment.assert_called_once()
    assert captured["data"]["status"] == "COMPLETED"
    assert captured["data"]["details"]["rollout_waited"] is True
    assert captured["data"]["details"]["rollout_settled"] is True
    assert captured["data"]["details"]["rollout_polls"] == 3


@pytest.mark.asyncio
async def test_rollback_wait_times_out_safely_without_raising(monkeypatch):
    agent = _make_agent()
    monkeypatch.setattr(agent_main.time, "sleep", lambda _sec: None)

    clock = {"t": 100.0}

    def fake_monotonic():
        clock["t"] += 15.0
        return clock["t"]

    monkeypatch.setattr(agent_main.time, "monotonic", fake_monotonic)

    agent.apps_v1.list_namespaced_replica_set.return_value = types.SimpleNamespace(items=[])
    agent.core_v1.list_namespaced_pod.return_value = types.SimpleNamespace(items=[])
    agent.apps_v1.read_namespaced_deployment.return_value = _make_deployment_state(
        "ecommerce-store-app", "test-lab", 7, 7, 2, 1, 1, 1, 3
    )

    captured = {}

    async def capture_send(msg):
        if isinstance(msg, ActionResultMessage):
            captured["data"] = msg.data.model_dump()

    agent.ws_client.send = AsyncMock(side_effect=capture_send)

    payload = ExecuteActionPayload(
        type="execute_action",
        data=ExecuteActionData(
            action_id="act-rb-timeout-1",
            action_type="ROLLBACK_DEPLOYMENT",
            target_name="ecommerce-store-app",
            namespace="test-lab",
            params={},
        ),
    )
    await agent._handle_incoming_ws_message(payload)

    assert captured["data"]["status"] == "COMPLETED"
    assert captured["data"]["details"]["rollout_waited"] is True
    assert captured["data"]["details"]["rollout_settled"] is False


def _make_k8s_pod(name: str, ready: bool = True, restarts: int = 0, phase: str = "Running"):
    return types.SimpleNamespace(
        metadata=types.SimpleNamespace(name=name, labels={"app": "ecommerce-store-app"}),
        status=types.SimpleNamespace(
            phase=phase,
            container_statuses=[
                types.SimpleNamespace(ready=ready, restart_count=restarts, state=types.SimpleNamespace(waiting=None))
            ],
        ),
    )


@pytest.mark.asyncio
async def test_replace_pod_refuses_blind_deletion_when_all_pods_healthy(monkeypatch):
    agent = _make_agent()
    monkeypatch.setattr(agent_main.time, "sleep", lambda _sec: None)

    agent.core_v1.list_namespaced_pod.return_value = types.SimpleNamespace(
        items=[
            _make_k8s_pod("ecommerce-store-app-65d77db4f4-aaa11", ready=True, restarts=0),
            _make_k8s_pod("ecommerce-store-app-65d77db4f4-bbb22", ready=True, restarts=0),
        ]
    )

    captured = {}

    async def capture_send(msg):
        if isinstance(msg, ActionResultMessage):
            captured["data"] = msg.data.model_dump()

    agent.ws_client.send = AsyncMock(side_effect=capture_send)

    payload = ExecuteActionPayload(
        type="execute_action",
        data=ExecuteActionData(
            action_id="act-replace-healthy-guard",
            action_type="REPLACE_POD",
            target_name="ecommerce-store-app",
            namespace="test-lab",
            params={"pod_name": "7a0f5383-1fd5-47a3-bc71-14cb5529472e"},
        ),
    )
    await agent._handle_incoming_ws_message(payload)

    agent.core_v1.delete_namespaced_pod.assert_not_called()
    assert captured["data"]["status"] == "FAILED"
    assert captured["data"]["details"]["strategy"] == "aborted_all_pods_healthy"


@pytest.mark.asyncio
async def test_replace_pod_deletes_unhealthy_pod_when_fault_present(monkeypatch):
    agent = _make_agent()
    monkeypatch.setattr(agent_main.time, "sleep", lambda _sec: None)

    agent.core_v1.list_namespaced_pod.return_value = types.SimpleNamespace(
        items=[
            _make_k8s_pod("ecommerce-store-app-65d77db4f4-healthy", ready=True, restarts=0),
            _make_k8s_pod("ecommerce-store-app-65d77db4f4-broken1", ready=False, restarts=3),
        ]
    )
    agent.apps_v1.read_namespaced_deployment.return_value = _make_deployment_state(
        "ecommerce-store-app", "test-lab", 7, 7, 2, 2, 2, 2, 2
    )

    captured = {}

    async def capture_send(msg):
        if isinstance(msg, ActionResultMessage):
            captured["data"] = msg.data.model_dump()

    agent.ws_client.send = AsyncMock(side_effect=capture_send)

    payload = ExecuteActionPayload(
        type="execute_action",
        data=ExecuteActionData(
            action_id="act-replace-broken-1",
            action_type="REPLACE_POD",
            target_name="ecommerce-store-app",
            namespace="test-lab",
            params={},
        ),
    )
    await agent._handle_incoming_ws_message(payload)

    agent.core_v1.delete_namespaced_pod.assert_called_once_with(
        name="ecommerce-store-app-65d77db4f4-broken1",
        namespace="test-lab",
    )
    assert captured["data"]["status"] == "COMPLETED"
    assert captured["data"]["details"]["replaced_pod"] == "ecommerce-store-app-65d77db4f4-broken1"


@pytest.mark.asyncio
async def test_scale_replicas_skips_noop_patch_when_already_healthy_at_target():
    agent = _make_agent()
    agent.apps_v1.read_namespaced_deployment.return_value = _make_deployment_state(
        "ecommerce-store-app", "test-lab", 3, 3, 2, 2, 2, 2, 2
    )

    captured = {}

    async def capture_send(msg):
        if isinstance(msg, ActionResultMessage):
            captured["data"] = msg.data.model_dump()

    agent.ws_client.send = AsyncMock(side_effect=capture_send)

    payload = ExecuteActionPayload(
        type="execute_action",
        data=ExecuteActionData(
            action_id="act-scale-noop-2to2",
            action_type="SCALE_REPLICAS",
            target_name="ecommerce-store-app",
            namespace="test-lab",
            params={"target_replicas": 2},
        ),
    )
    await agent._handle_incoming_ws_message(payload)

    agent.apps_v1.patch_namespaced_deployment_scale.assert_not_called()
    assert captured["data"]["status"] == "COMPLETED"
    assert captured["data"]["details"]["replicas"] == 2
    assert captured["data"]["details"]["current_replicas"] == 2
    assert captured["data"]["details"]["previous_replicas"] == 2
    assert captured["data"]["details"]["scale_direction"] == "unchanged"
    assert captured["data"]["details"]["already_at_target"] is True
