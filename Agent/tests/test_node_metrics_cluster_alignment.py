import types
from unittest.mock import AsyncMock, MagicMock

import pytest

from selfheal_agent.collectors.nodes import NodeSummary
from selfheal_agent.config import AgentConfig
from selfheal_agent.main import AgentService
from selfheal_agent.telemetry.schemas import (
    AgentNodeMetricsData,
    NodeMetricsMessage,
)


def _make_agent() -> AgentService:
    config = AgentConfig(
        AGENT_SERVER_URL="ws://localhost:5000/agent/ws",
        AGENT_HTTP_URL="http://localhost:5000",
        AGENT_TOKEN="test-token-123",
    )
    agent = AgentService(config)
    agent.ws_client.send = AsyncMock()
    agent.metrics_manager.aggregate_metrics = AsyncMock(return_value=[])
    agent.pods_collector.list_pods = MagicMock(return_value=[])
    agent.deployments_collector.get_replicas_map = MagicMock(return_value={})
    return agent


@pytest.mark.asyncio
async def test_metrics_loop_aligns_single_node_with_k8s_capacity_over_host_proc(monkeypatch):
    agent = _make_agent()

    # K8s node has 4 cores & 5.8 GiB RAM, while host NodeResourceCollector reports ~21 GiB RAM
    k8s_ram_bytes = int(5.8 * 1024 * 1024 * 1024)
    minikube_node = NodeSummary(
        name="minikube",
        ready=True,
        cpu_allocatable_millicores=4000.0,
        memory_allocatable_bytes=k8s_ram_bytes,
        cpu_capacity_millicores=4000.0,
        memory_capacity_bytes=k8s_ram_bytes,
    )
    agent.nodes_collector.list_nodes = MagicMock(return_value=[minikube_node])
    agent.nodes_collector.get_cluster_node_metrics = MagicMock(
        return_value={
            "minikube": {
                "cpu_millicores": 290.0,
                "memory_bytes": float(int(2.3 * 1024 * 1024 * 1024)),
            }
        }
    )

    host_snap = AgentNodeMetricsData(
        node_name="host-machine",
        timestamp="2026-11-29T00:00:00Z",
        cpu_usage_percent=12.0,
        cpu_cores=16,
        ram_total_bytes=21 * 1024 * 1024 * 1024,
        ram_used_bytes=int(8.35 * 1024 * 1024 * 1024),
        ram_available_bytes=int(12.65 * 1024 * 1024 * 1024),
        ram_usage_percent=39.8,
        disk_total_bytes=100 * 1024 * 1024 * 1024,
        disk_used_bytes=13 * 1024 * 1024 * 1024,
        disk_available_bytes=87 * 1024 * 1024 * 1024,
        disk_usage_percent=13.0,
    )
    agent.node_resource_collector.collect_snapshot = MagicMock(return_value=host_snap)

    sent_node_msgs = []

    async def capture_send(msg):
        if isinstance(msg, NodeMetricsMessage):
            sent_node_msgs.append(msg.data)
            agent._is_running = False

    agent.ws_client.send = AsyncMock(side_effect=capture_send)
    agent._is_running = True
    await agent._metrics_loop()

    assert len(sent_node_msgs) == 1
    data = sent_node_msgs[0]
    assert data.node_name == "minikube"
    assert data.cpu_cores == 4
    assert data.ram_total_bytes == k8s_ram_bytes
    assert data.ram_used_bytes == int(2.3 * 1024 * 1024 * 1024)
    assert data.metadata.get("source") == "metrics.k8s.io"


@pytest.mark.asyncio
async def test_metrics_loop_falls_back_to_host_snapshot_when_metrics_server_unavailable():
    agent = _make_agent()

    minikube_node = NodeSummary(
        name="minikube",
        ready=True,
        cpu_capacity_millicores=4000.0,
        memory_capacity_bytes=6 * 1024 * 1024 * 1024,
    )
    agent.nodes_collector.list_nodes = MagicMock(return_value=[minikube_node])
    agent.nodes_collector.get_cluster_node_metrics = MagicMock(return_value={})

    host_snap = AgentNodeMetricsData(
        node_name="minikube",
        timestamp="2026-11-29T00:00:00Z",
        cpu_usage_percent=7.2,
        cpu_cores=4,
        ram_total_bytes=6 * 1024 * 1024 * 1024,
        ram_used_bytes=2 * 1024 * 1024 * 1024,
        ram_available_bytes=4 * 1024 * 1024 * 1024,
        ram_usage_percent=33.3,
        disk_total_bytes=100 * 1024 * 1024 * 1024,
        disk_used_bytes=13 * 1024 * 1024 * 1024,
        disk_available_bytes=87 * 1024 * 1024 * 1024,
        disk_usage_percent=13.0,
    )
    agent.node_resource_collector.collect_snapshot = MagicMock(return_value=host_snap)

    sent_node_msgs = []

    async def capture_send(msg):
        if isinstance(msg, NodeMetricsMessage):
            sent_node_msgs.append(msg.data)
            agent._is_running = False

    agent.ws_client.send = AsyncMock(side_effect=capture_send)
    agent._is_running = True
    await agent._metrics_loop()

    assert len(sent_node_msgs) == 1
    assert sent_node_msgs[0].node_name == "minikube"
    assert sent_node_msgs[0].ram_used_bytes == 2 * 1024 * 1024 * 1024
