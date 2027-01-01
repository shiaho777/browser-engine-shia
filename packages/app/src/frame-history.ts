import type { NodeId } from "@browser-engine/ir";
import type { SessionEntrySnapshot } from "./session.js";

export interface FrameHistorySnapshot {
  readonly entry: SessionEntrySnapshot;
  readonly credentialless?: true;
  readonly children: ReadonlyArray<{
    readonly ownerElement: NodeId;
    readonly signature: string;
    readonly snapshot: FrameHistorySnapshot;
  }>;
}

export interface FrameHistoryStep {
  readonly id: number;
  readonly snapshot: FrameHistorySnapshot;
}

export interface FrameHistoryPosition {
  readonly index: number;
  readonly length: number;
}

export interface FrameHistoryBridge {
  readonly publish: (step: FrameHistoryStep, operation: "initial" | "push" | "replace") => void;
  readonly syncPosition?: () => Promise<FrameHistoryPosition>;
  readonly discard: (ids: readonly number[]) => void;
  readonly go: (delta: number) => void;
}
