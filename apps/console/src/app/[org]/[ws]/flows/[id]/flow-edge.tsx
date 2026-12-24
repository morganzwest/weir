'use client';

// A connection on the canvas (T5.2, prototype build-pages §3.3; straight lines, D-306): straight
// segments with right-angle turns from the output port to the input port, with an arrowhead, a
// wide invisible path for selection (React Flow's interaction width), the branch word (Yes, No,
// Approved…) on the line just below its port for steps with more than one way out, the `hot`
// pulse the live traffic overlay (T5.7) turns on for edges a running run is crossing, and a
// visible focus indicator for keyboard users (T8.6).

import { cn } from '@weir/ui';
import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getSmoothStepPath,
} from '@xyflow/react';
import { memo } from 'react';

interface StepEdgeData extends Record<string, unknown> {
  port: string;
  /** The branch word for ports of a step with several ways out; null for a single way out. */
  label: string | null;
  hot?: boolean;
}

export type StepEdge = Edge<StepEdgeData, 'step'>;

/** How far below its port a branch word sits, in canvas pixels. */
const LABEL_DROP = 22;

function StepEdgeView(props: EdgeProps<StepEdge>) {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected } =
    props;
  const [path] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    borderRadius: 4,
    offset: 24,
  });
  return (
    <>
      <BaseEdge
        id={props.id}
        path={path}
        {...(props.markerEnd ? { markerEnd: props.markerEnd } : {})}
        interactionWidth={20}
        className={cn(
          '!stroke-[1.5] !stroke-muted-foreground/70',
          selected && '!stroke-primary !stroke-2',
          // An SVG group draws no outline: a focused connection shows a thick ring-coloured line
          // instead (WCAG 2.4.7, T8.6).
          '[g:focus-visible_&]:!stroke-ring [g:focus-visible_&]:!stroke-[3]',
          data?.hot && 'animate-pulse !stroke-info',
        )}
      />
      {data?.label ? (
        <EdgeLabelRenderer>
          <div
            aria-hidden="true"
            style={{
              transform: `translate(-50%, -50%) translate(${sourceX}px, ${sourceY + LABEL_DROP}px)`,
            }}
            className={cn(
              'nodrag nopan pointer-events-none absolute z-[1001] rounded-full border bg-card px-2.5 py-px font-semibold text-[12px] text-foreground',
              selected && 'border-primary',
            )}
          >
            {data.label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

export const FlowStepEdge = memo(StepEdgeView);
