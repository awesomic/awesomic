type RaceDefinition = Record<string, readonly string[]>;
type OperationName<Definition extends RaceDefinition> = Extract<keyof Definition, string>;
type InstructionPoint<
  Definition extends RaceDefinition,
  Operation extends OperationName<Definition>,
> = Definition[Operation][number] & string;

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

interface RaceGate {
  operation: string;
  instructionPoint: string;
  paused: Deferred;
  released: Deferred;
  didPause: boolean;
  didRelease: boolean;
}

export interface RaceHarness<Definition extends RaceDefinition> {
  pauseAt<Operation extends OperationName<Definition>>(
    operation: Operation,
    instructionPoint: InstructionPoint<Definition, Operation>,
  ): Promise<void>;
  waitUntilPaused<Operation extends OperationName<Definition>>(
    operation: Operation,
    instructionPoint: InstructionPoint<Definition, Operation>,
  ): Promise<void>;
  release<Operation extends OperationName<Definition>>(
    operation: Operation,
    instructionPoint: InstructionPoint<Definition, Operation>,
  ): void;
  assertComplete(): void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    promise,
    resolve,
  };
}

function gateLabel(operation: string, instructionPoint: string): string {
  return `${operation}.${instructionPoint}`;
}

/**
 * Creates explicit pause/release gates for exactly two concurrent test operations.
 *
 * Production seams call `pauseAt()` at a named instruction point. The test waits
 * for that exact gate with `waitUntilPaused()` and releases it in the intended
 * order. No timer, sleep, or scheduler ordering participates in the race.
 */
export function createRaceHarness<const Definition extends RaceDefinition>(
  definition: Definition,
): RaceHarness<Definition> {
  const operations = Object.entries(definition);
  if (operations.length !== 2) {
    throw new Error(`Race harness requires exactly two operations; received ${operations.length}`);
  }

  const gates = new Map<string, Map<string, RaceGate>>();
  for (const [operation, instructionPoints] of operations) {
    if (operation.trim().length === 0) {
      throw new Error("Race harness operation names must not be empty");
    }
    if (instructionPoints.length === 0) {
      throw new Error(`Race harness operation "${operation}" requires at least one instruction point`);
    }

    const operationGates = new Map<string, RaceGate>();
    for (const instructionPoint of instructionPoints) {
      if (instructionPoint.trim().length === 0) {
        throw new Error(`Race harness instruction points for "${operation}" must not be empty`);
      }
      if (operationGates.has(instructionPoint)) {
        throw new Error(`Race harness instruction point "${gateLabel(operation, instructionPoint)}" is duplicated`);
      }
      operationGates.set(instructionPoint, {
        operation,
        instructionPoint,
        paused: createDeferred(),
        released: createDeferred(),
        didPause: false,
        didRelease: false,
      });
    }
    gates.set(operation, operationGates);
  }

  function gate(operation: string, instructionPoint: string): RaceGate {
    const found = gates.get(operation)?.get(instructionPoint);
    if (!found) {
      throw new Error(`Unknown race harness instruction point "${gateLabel(operation, instructionPoint)}"`);
    }
    return found;
  }

  return {
    async pauseAt(operation, instructionPoint) {
      const selected = gate(operation, instructionPoint);
      if (selected.didPause) {
        throw new Error(
          `Race harness instruction point "${gateLabel(operation, instructionPoint)}" paused more than once`,
        );
      }
      selected.didPause = true;
      selected.paused.resolve();
      await selected.released.promise;
    },

    waitUntilPaused(operation, instructionPoint) {
      return gate(operation, instructionPoint).paused.promise;
    },

    release(operation, instructionPoint) {
      const selected = gate(operation, instructionPoint);
      if (!selected.didPause) {
        throw new Error(
          `Race harness instruction point "${gateLabel(operation, instructionPoint)}" released before it paused`,
        );
      }
      if (selected.didRelease) {
        throw new Error(
          `Race harness instruction point "${gateLabel(operation, instructionPoint)}" released more than once`,
        );
      }
      selected.didRelease = true;
      selected.released.resolve();
    },

    assertComplete() {
      const incomplete = [...gates.values()]
        .flatMap((operationGates) => [...operationGates.values()])
        .filter((selected) => !selected.didPause || !selected.didRelease)
        .map((selected) => gateLabel(selected.operation, selected.instructionPoint));
      if (incomplete.length > 0) {
        throw new Error(`Race harness has incomplete instruction points: ${incomplete.join(", ")}`);
      }
    },
  };
}
