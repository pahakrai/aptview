import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { db } from '../../database/client';
import { decomposedTasks, subTasks } from '../../database/schema';
import { DecompositionRequest } from '@aigov/shared-types';

/**
 * DecompositionProcessor — BullMQ worker for task decomposition.
 *
 * Inline mode: persists placeholder defaults (dev-friendly, no external calls).
 *
 * Decomposition is hierarchical: a sprint decomposes into tasks, each of
 * which can decompose further into sub-tasks (via parentTaskId).
 */

@Processor('decomposition')
export class DecompositionProcessor extends WorkerHost {
  async process(
    job: Job<DecompositionRequest>,
  ): Promise<{ taskId: string }> {
    const {
      organizationId,
      repositoryId,
      source,
      sourceTaskId,
      sourceTaskTitle,
      sourceTaskDescription,
      parentTaskId,
    } = job.data;

    const [task] = await db
      .insert(decomposedTasks)
      .values({
        organizationId,
        repositoryId,
        source,
        sourceTaskId,
        sourceTaskTitle,
        parentTaskId: parentTaskId ?? null,
        confidence: 'medium',
        needsClarification: false,
        humanOverridesNeeded: 0,
        estimatedLoc: 120,
        filesInScope: ['src/services/example.ts', 'src/types/example.ts'],
        filesForbidden: ['config/secrets.ts', 'migrations/', 'infra/'],
      })
      .returning();

    // Insert placeholder sub-tasks in inline mode
    await db.insert(subTasks).values([
      {
        decomposedTaskId: task.id,
        title: 'Implement core logic',
        description: sourceTaskDescription || 'Core implementation',
        estimatedLoc: 60,
        filesInScope: ['src/services/example.ts'],
        acceptanceCriteria: ['Feature works as described'],
        complexity: 3,
        priority: 0,
        status: 'pending' as const,
      },
      {
        decomposedTaskId: task.id,
        title: 'Add type definitions',
        description: 'TypeScript interfaces and types',
        estimatedLoc: 30,
        filesInScope: ['src/types/example.ts'],
        acceptanceCriteria: ['All types are exported', 'No `any` usage'],
        complexity: 2,
        priority: 1,
        status: 'pending' as const,
      },
      {
        decomposedTaskId: task.id,
        title: 'Write tests',
        description: 'Unit and integration tests',
        estimatedLoc: 30,
        filesInScope: ['src/services/example.test.ts'],
        acceptanceCriteria: [
          'Coverage above 80%',
          'Edge cases tested',
        ],
        complexity: 2,
        priority: 2,
        status: 'pending' as const,
      },
    ]);

    console.log(
      `Decomposition ${task.id} complete for task "${sourceTaskTitle}"`,
    );

    return { taskId: task.id };
  }
}
