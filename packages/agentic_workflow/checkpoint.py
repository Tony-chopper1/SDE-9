"""
Workflow Checkpointing, State Durability, and Failure Recovery.

Provides checkpoint models, in-memory and disk-persisted stores, and recovery
helpers enabling long-running workflows to pause, recover from step failures,
and resume without re-running completed idempotent steps.
"""

from __future__ import annotations

import json
import os
import threading
import time
from abc import ABC, abstractmethod
from typing import Any, Dict, List, Optional, Union

from packages.agentic_workflow.models import (
    AgentState,
    PlanStatus,
    WorkflowCheckpoint,
    WorkflowPlan,
    WorkflowStep,
)


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class CheckpointError(Exception):
    """Base exception for workflow checkpoint operations."""


class CheckpointNotFoundError(CheckpointError):
    """Raised when a requested checkpoint cannot be found in the store."""

    def __init__(self, checkpoint_id: str) -> None:
        self.checkpoint_id = checkpoint_id
        super().__init__(f"Checkpoint '{checkpoint_id}' not found.")


# ---------------------------------------------------------------------------
# Checkpoint Store Abstract Base
# ---------------------------------------------------------------------------


class CheckpointStore(ABC):
    """Abstract interface for storing and retrieving workflow execution checkpoints."""

    @abstractmethod
    def save(self, checkpoint: WorkflowCheckpoint) -> None:
        """Persist a workflow execution checkpoint."""

    @abstractmethod
    def get(self, checkpoint_id: str) -> Optional[WorkflowCheckpoint]:
        """Retrieve a checkpoint by unique checkpoint ID."""

    @abstractmethod
    def get_latest(self, plan_id: str) -> Optional[WorkflowCheckpoint]:
        """Retrieve the most recent checkpoint for a given action plan."""

    @abstractmethod
    def list_for_plan(self, plan_id: str) -> List[WorkflowCheckpoint]:
        """List all recorded checkpoints for a given plan in chronological order."""

    @abstractmethod
    def delete(self, checkpoint_id: str) -> bool:
        """Delete a checkpoint from the store."""

    @abstractmethod
    def clear(self) -> None:
        """Remove all checkpoints."""


# ---------------------------------------------------------------------------
# In-Memory Checkpoint Store
# ---------------------------------------------------------------------------


class InMemoryCheckpointStore(CheckpointStore):
    """Thread-safe in-memory implementation of :class:`CheckpointStore`."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._checkpoints: Dict[str, WorkflowCheckpoint] = {}
        self._plan_index: Dict[str, List[str]] = {}

    def save(self, checkpoint: WorkflowCheckpoint) -> None:
        with self._lock:
            self._checkpoints[checkpoint.checkpoint_id] = checkpoint
            plan_ids = self._plan_index.setdefault(checkpoint.plan_id, [])
            if checkpoint.checkpoint_id not in plan_ids:
                plan_ids.append(checkpoint.checkpoint_id)

    def get(self, checkpoint_id: str) -> Optional[WorkflowCheckpoint]:
        with self._lock:
            return self._checkpoints.get(checkpoint_id)

    def get_latest(self, plan_id: str) -> Optional[WorkflowCheckpoint]:
        with self._lock:
            ids = self._plan_index.get(plan_id, [])
            if not ids:
                return None
            return self._checkpoints.get(ids[-1])

    def list_for_plan(self, plan_id: str) -> List[WorkflowCheckpoint]:
        with self._lock:
            ids = self._plan_index.get(plan_id, [])
            return [self._checkpoints[cid] for cid in ids if cid in self._checkpoints]

    def delete(self, checkpoint_id: str) -> bool:
        with self._lock:
            cp = self._checkpoints.pop(checkpoint_id, None)
            if cp is not None:
                plan_ids = self._plan_index.get(cp.plan_id, [])
                if checkpoint_id in plan_ids:
                    plan_ids.remove(checkpoint_id)
                return True
            return False

    def clear(self) -> None:
        with self._lock:
            self._checkpoints.clear()
            self._plan_index.clear()


# ---------------------------------------------------------------------------
# File-Based Checkpoint Store
# ---------------------------------------------------------------------------


class FileCheckpointStore(CheckpointStore):
    """Filesystem-backed checkpoint store for cross-process crash recovery."""

    def __init__(self, directory: str) -> None:
        self.directory = directory
        os.makedirs(directory, exist_ok=True)
        self._lock = threading.Lock()

    def _file_path(self, checkpoint_id: str) -> str:
        return os.path.join(self.directory, f"{checkpoint_id}.json")

    def save(self, checkpoint: WorkflowCheckpoint) -> None:
        with self._lock:
            path = self._file_path(checkpoint.checkpoint_id)
            data = checkpoint.model_dump(mode="json")
            tmp_path = f"{path}.tmp"
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
            os.replace(tmp_path, path)

    def get(self, checkpoint_id: str) -> Optional[WorkflowCheckpoint]:
        path = self._file_path(checkpoint_id)
        if not os.path.exists(path):
            return None
        with self._lock:
            try:
                with open(path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                return WorkflowCheckpoint.model_validate(data)
            except Exception:
                return None

    def get_latest(self, plan_id: str) -> Optional[WorkflowCheckpoint]:
        cps = self.list_for_plan(plan_id)
        return cps[-1] if cps else None

    def list_for_plan(self, plan_id: str) -> List[WorkflowCheckpoint]:
        with self._lock:
            results: List[WorkflowCheckpoint] = []
            if not os.path.exists(self.directory):
                return results
            for filename in os.listdir(self.directory):
                if filename.endswith(".json"):
                    path = os.path.join(self.directory, filename)
                    try:
                        with open(path, "r", encoding="utf-8") as f:
                            data = json.load(f)
                        cp = WorkflowCheckpoint.model_validate(data)
                        if cp.plan_id == plan_id:
                            results.append(cp)
                    except Exception:
                        continue
            results.sort(key=lambda c: c.created_at)
            return results

    def delete(self, checkpoint_id: str) -> bool:
        path = self._file_path(checkpoint_id)
        with self._lock:
            if os.path.exists(path):
                try:
                    os.remove(path)
                    return True
                except OSError:
                    return False
            return False

    def clear(self) -> None:
        with self._lock:
            if os.path.exists(self.directory):
                for filename in os.listdir(self.directory):
                    if filename.endswith(".json"):
                        try:
                            os.remove(os.path.join(self.directory, filename))
                        except OSError:
                            pass


# ---------------------------------------------------------------------------
# Workflow Recovery Manager
# ---------------------------------------------------------------------------


class WorkflowRecoveryManager:
    """Orchestrates checkpoint creation, plan restoration, and failure resumption."""

    def __init__(self, store: Optional[CheckpointStore] = None) -> None:
        self.store: CheckpointStore = store or InMemoryCheckpointStore()

    def create_checkpoint(
        self,
        plan: WorkflowPlan,
        agent_state: Union[AgentState, str],
        step_index: int = 0,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> WorkflowCheckpoint:
        """Capture a snapshot of the current workflow execution state and persist it."""
        completed_ids = [s.id for s in plan.steps if s.status == "completed"]
        step_results = {s.id: s.result for s in plan.steps if s.result is not None}
        idempotency_keys = {
            s.id: getattr(s, "idempotency_key", None)
            for s in plan.steps
            if getattr(s, "idempotency_key", None) is not None
        }

        # Safe serialized snapshot of plan
        plan_snapshot = plan.model_dump(mode="json")

        checkpoint = WorkflowCheckpoint(
            plan_id=plan.plan_id,
            session_id=plan.session_id,
            step_index=step_index,
            completed_step_ids=completed_ids,
            step_results=step_results,
            plan_status=plan.status,
            agent_state=agent_state.value if isinstance(agent_state, AgentState) else str(agent_state),
            idempotency_keys=idempotency_keys,
            plan_snapshot=plan_snapshot,
            created_at=time.time(),
            metadata=metadata or {},
        )
        self.store.save(checkpoint)
        return checkpoint

    def get_latest_checkpoint(self, plan_id: str) -> Optional[WorkflowCheckpoint]:
        """Fetch the most recent checkpoint for *plan_id*."""
        return self.store.get_latest(plan_id)

    def restore_plan(
        self,
        checkpoint: WorkflowCheckpoint,
        reset_failed_step: bool = True,
    ) -> WorkflowPlan:
        """Reconstruct a :class:`WorkflowPlan` from a checkpoint snapshot.

        Args:
            checkpoint: Snapshot to restore from.
            reset_failed_step: If True, steps marked as 'failed' are reset to 'pending'
                so they can be safely re-attempted on resume.

        Returns:
            A restored :class:`WorkflowPlan` ready for continuation.
        """
        raw = checkpoint.plan_snapshot
        if not raw:
            raise CheckpointError(f"Checkpoint '{checkpoint.checkpoint_id}' lacks plan snapshot.")

        plan = WorkflowPlan.model_validate(raw)

        # Restore results and completed statuses
        for step in plan.steps:
            if step.id in checkpoint.completed_step_ids:
                step.status = "completed"
                if step.id in checkpoint.step_results:
                    step.result = checkpoint.step_results[step.id]
            elif step.status == "failed" and reset_failed_step:
                step.status = "pending"
                step.error = None

        return plan

    def can_resume(self, checkpoint: WorkflowCheckpoint) -> bool:
        """Determine whether execution can be resumed from *checkpoint*."""
        raw_status = (
            checkpoint.plan_status.value
            if hasattr(checkpoint.plan_status, "value")
            else str(checkpoint.plan_status)
        ).upper()

        if raw_status in ("COMPLETED", "REJECTED", "CANCELLED"):
            return False

        # Can resume if there are uncompleted steps
        raw_steps = checkpoint.plan_snapshot.get("steps", [])
        total_steps = len(raw_steps)
        completed_steps = len(checkpoint.completed_step_ids)
        return completed_steps < total_steps

    def get_uncompleted_step_ids(
        self,
        plan: WorkflowPlan,
        checkpoint: Optional[WorkflowCheckpoint] = None,
    ) -> List[str]:
        """Return IDs of steps that still need to be executed."""
        completed = set(checkpoint.completed_step_ids) if checkpoint else {
            s.id for s in plan.steps if s.status == "completed"
        }
        return [s.id for s in plan.steps if s.id not in completed]
