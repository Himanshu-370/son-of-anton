import type { Operation } from '../actions.js';
import { jobOperations } from './job.js';
import { lessonOperation } from './lesson.js';
import { settingOperations } from './setting.js';
import { specOperations } from './spec.js';
import type { OperationEntry } from './support.js';

/*
 * The Operation registry: one entry per kind of Operation, in four family files. Adding a kind means adding its
 * entry; the type below refuses to compile until every kind has one. `status` is read-only and has no entry.
 */
export type OperationKind = Exclude<Operation['kind'], 'status'>;
export type RunnableOperation = Exclude<Operation, { kind: 'status' }>;

const operations: { [K in OperationKind]: OperationEntry<Extract<Operation, { kind: K }>> } = {
  ...jobOperations, ...specOperations, ...settingOperations, lesson: lessonOperation,
};

/** The entry for an Operation. The cast is the one place the kind-to-entry correlation is asserted. */
export const entryFor = <O extends RunnableOperation>(op: O): OperationEntry<O> => operations[op.kind as OperationKind] as unknown as OperationEntry<O>;
