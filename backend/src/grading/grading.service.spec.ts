import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  ActivityType,
  ContentKind,
  ModuleGradeStatus,
  ModuleStatus,
  Prisma,
  RecoveryStage,
  Role,
  SubmissionStatus,
} from '@prisma/client';
import { GradingService } from './grading.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { gradeSubmissionSchema } from './dto/grading.dto';

describe('GradingService.gradeSubmission (notas después del cierre)', () => {
  function build(initialSubmission: Record<string, unknown> | null = null) {
    const content = {
      kind: ContentKind.ACTIVITY,
      title: 'Actividad cerrada',
      maxScore: new Prisma.Decimal(100),
      recoveryStage: null as RecoveryStage | null,
      moduleId: 'module',
      module: { name: 'Módulo', courseId: 'course' },
    };
    // Simula el estado persistido para comprobar alta, corrección y recálculo
    // real sin reemplazar recomputeModuleGrade con un spy.
    let submission = initialSubmission;
    const prisma = {
      moduleContent: { findUnique: jest.fn().mockResolvedValue(content) },
      moduleTeacher: { findUnique: jest.fn().mockResolvedValue({ id: 'rel' }) },
      user: {
        findUnique: jest.fn().mockResolvedValue({ role: Role.PROFESSOR }),
      },
      enrollment: { findUnique: jest.fn().mockResolvedValue({ id: 'enroll' }) },
      courseModule: {
        findUnique: jest.fn().mockResolvedValue({
          status: ModuleStatus.FINISHED,
          course: { passingScore: new Prisma.Decimal(71) },
          contents: [
            { id: 'activity', maxScore: 100, weight: 80, recoveryStage: null },
            { id: 'ungraded', maxScore: 100, weight: 20, recoveryStage: null },
          ],
        }),
      },
      submission: {
        upsert: jest
          .fn()
          .mockImplementation(
            (args: {
              create: Record<string, unknown>;
              update: Record<string, unknown>;
            }) => {
              submission = submission
                ? { ...submission, ...args.update }
                : { ...args.create };
              return Promise.resolve(submission);
            },
          ),
        findMany: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve(submission ? [submission] : []),
          ),
      },
      moduleGrade: { upsert: jest.fn().mockResolvedValue({}) },
    };
    const notifications = { createMany: jest.fn().mockResolvedValue([]) };
    const service = new GradingService(
      prisma as unknown as PrismaService,
      notifications as unknown as NotificationsService,
    );
    return {
      service,
      prisma,
      notifications,
      content,
      submission: () => submission,
    };
  }

  it('crea una nota sin entrega y permite corregirla en un módulo concluido', async () => {
    const { service, prisma, submission } = build();
    await service.gradeSubmission('teacher', 'activity', 'student', {
      score: 60,
    });
    expect(submission()).toMatchObject({
      contentId: 'activity',
      studentId: 'student',
      score: new Prisma.Decimal(60),
      status: SubmissionStatus.GRADED,
      gradedById: 'teacher',
      gradedAt: expect.any(Date) as Date,
    });
    expect(submission()).not.toHaveProperty('submittedAt');
    expect(prisma.moduleGrade.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          finalScore: new Prisma.Decimal(48),
          status: ModuleGradeStatus.FAILED,
        }) as unknown,
      }),
    );

    await service.gradeSubmission('teacher', 'activity', 'student', {
      score: 95,
    });
    expect(prisma.moduleGrade.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          finalScore: new Prisma.Decimal(76),
          status: ModuleGradeStatus.PASSED,
        }) as unknown,
      }),
    );
  });

  it('conserva la retroalimentación cuando la libreta solo cambia el puntaje', async () => {
    const delivery = {
      contentId: 'activity',
      text: 'Entrega original',
      fileUrl: '/files/submissions/tarea.pdf',
      submittedAt: new Date('2026-01-01T12:00:00Z'),
    };
    const { service, submission } = build(delivery);
    await service.gradeSubmission('teacher', 'activity', 'student', {
      score: 70,
      feedback: 'Trabajo presencial',
    });
    await service.gradeSubmission('teacher', 'activity', 'student', {
      score: 80,
    });
    expect(submission()?.feedback).toBe('Trabajo presencial');
    expect(submission()).toMatchObject(delivery);
    await service.gradeSubmission('teacher', 'activity', 'student', {
      score: 80,
      feedback: '',
    });
    expect(submission()?.feedback).toBeNull();
  });

  it('permite al ADMIN calificar sin estar asignado al módulo, incluido cero', async () => {
    const { service, prisma, submission } = build();
    prisma.moduleTeacher.findUnique.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({ role: Role.ADMIN });
    await service.gradeSubmission('admin', 'activity', 'student', { score: 0 });
    expect(submission()?.score).toEqual(new Prisma.Decimal(0));
  });

  it.each([Role.PROFESSOR, Role.STUDENT])(
    'rechaza al usuario %s sin docencia asignada',
    async (role) => {
      const { service, prisma } = build();
      prisma.moduleTeacher.findUnique.mockResolvedValue(null);
      prisma.user.findUnique.mockResolvedValue({ role });
      await expect(
        service.gradeSubmission('other', 'activity', 'student', { score: 80 }),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.submission.upsert).not.toHaveBeenCalled();
    },
  );

  it('rechaza estudiantes no inscritos y puntajes sobre el máximo', async () => {
    const { service, prisma } = build();
    await expect(
      service.gradeSubmission('teacher', 'activity', 'student', { score: 101 }),
    ).rejects.toThrow('La nota no puede superar 100');
    prisma.enrollment.findUnique.mockResolvedValue(null);
    await expect(
      service.gradeSubmission('teacher', 'activity', 'student', { score: 80 }),
    ).rejects.toThrow('El estudiante no está inscrito');
    expect(prisma.submission.upsert).not.toHaveBeenCalled();
  });

  it.each([RecoveryStage.RECUPERATORIO, RecoveryStage.SEGUNDA_INSTANCIA])(
    'no abre la calificación directa de %s en módulos concluidos',
    async (stage) => {
      const { service, prisma, content } = build();
      content.recoveryStage = stage;
      await expect(
        service.gradeSubmission('teacher', 'activity', 'student', {
          score: 80,
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.submission.upsert).not.toHaveBeenCalled();
    },
  );

  it.each([-1, NaN, Infinity])('el DTO rechaza el puntaje %s', (score) => {
    expect(gradeSubmissionSchema.safeParse({ score }).success).toBe(false);
  });
});

/**
 * Regla institucional del recuperatorio / segunda instancia:
 * la nota final del módulo es LA MAYOR entre {nota ponderada, recuperatorio,
 * segunda instancia}, con las notas de recuperación topeadas en la nota
 * mínima de aprobación asignada al programa (`course.passingScore`, 71 por
 * defecto). Superar el mínimo solo es posible sin entrar a recuperación.
 */
describe('GradingService.recomputeModuleGrade (regla de recuperación)', () => {
  const PASSING = 71;

  // Actividad regular única (peso 100, sobre 100) + exámenes de recuperación
  // opcionales; los puntajes llegan por `subs` (entregas GRADED).
  function build(opts: {
    weightedScore: number;
    recuperatorio?: number;
    segunda?: number;
    passing?: number;
    moduleStatus?: ModuleStatus;
    includeWeightedSubmission?: boolean;
    weight?: number;
  }) {
    const contents = [
      {
        id: 'act',
        maxScore: 100,
        weight: opts.weight ?? 100,
        recoveryStage: null,
      },
    ] as {
      id: string;
      maxScore: number | null;
      weight: number | null;
      recoveryStage: RecoveryStage | null;
    }[];
    const subs =
      opts.includeWeightedSubmission === false
        ? []
        : [{ contentId: 'act', score: opts.weightedScore }];
    if (opts.recuperatorio !== undefined) {
      contents.push({
        id: 'rec',
        maxScore: 100,
        weight: 0,
        recoveryStage: RecoveryStage.RECUPERATORIO,
      });
      subs.push({ contentId: 'rec', score: opts.recuperatorio });
    }
    if (opts.segunda !== undefined) {
      contents.push({
        id: 'seg',
        maxScore: 100,
        weight: 0,
        recoveryStage: RecoveryStage.SEGUNDA_INSTANCIA,
      });
      subs.push({ contentId: 'seg', score: opts.segunda });
    }

    const upsert = jest.fn().mockResolvedValue({});
    const prisma = {
      courseModule: {
        findUnique: jest.fn().mockResolvedValue({
          status: opts.moduleStatus ?? ModuleStatus.ACTIVE,
          course: {
            passingScore: new Prisma.Decimal(opts.passing ?? PASSING),
          },
          contents,
        }),
      },
      submission: {
        findMany: jest
          .fn()
          .mockImplementation(
            ({ where }: { where: { contentId: { in: string[] } } }) =>
              Promise.resolve(
                subs.filter((s) => where.contentId.in.includes(s.contentId)),
              ),
          ),
      },
      moduleGrade: { upsert },
    } as unknown as PrismaService;
    const service = new GradingService(prisma, {} as NotificationsService);
    return { service, upsert };
  }

  async function finalGrade(opts: Parameters<typeof build>[0]) {
    const { service, upsert } = build(opts);
    await service.recomputeModuleGrade('student', 'module', null);
    const [args] = upsert.mock.calls[0] as [
      { update: { finalScore: Prisma.Decimal; status: ModuleGradeStatus } },
    ];
    const data = args.update;
    return { score: Number(data.finalScore), status: data.status };
  }

  it('sin recuperación conserva la nota ponderada (puede superar 71)', async () => {
    expect(await finalGrade({ weightedScore: 90 })).toEqual({
      score: 90,
      status: ModuleGradeStatus.PASSED,
    });
  });

  it('recuperatorio > 71 se topea en 71', async () => {
    expect(await finalGrade({ weightedScore: 60, recuperatorio: 95 })).toEqual({
      score: 71,
      status: ModuleGradeStatus.PASSED,
    });
  });

  it('recuperatorio aprobado con menos de 71 queda tal cual', async () => {
    // 71 exacto aprueba; bajo el mínimo la nota mayor manda (ver siguientes).
    expect(await finalGrade({ weightedScore: 60, recuperatorio: 71 })).toEqual({
      score: 71,
      status: ModuleGradeStatus.PASSED,
    });
  });

  it('recuperatorio peor que la nota del módulo no la baja', async () => {
    expect(await finalGrade({ weightedScore: 65, recuperatorio: 40 })).toEqual({
      score: 65,
      status: ModuleGradeStatus.FAILED,
    });
  });

  it('recuperatorio mejor pero reprobado sube la nota sin aprobar', async () => {
    expect(await finalGrade({ weightedScore: 50, recuperatorio: 68 })).toEqual({
      score: 68,
      status: ModuleGradeStatus.FAILED,
    });
  });

  it('entre recuperatorio y segunda instancia gana la mayor (con tope)', async () => {
    expect(
      await finalGrade({ weightedScore: 50, recuperatorio: 68, segunda: 90 }),
    ).toEqual({ score: 71, status: ModuleGradeStatus.PASSED });
  });

  it('segunda instancia peor que el recuperatorio no lo pisa', async () => {
    expect(
      await finalGrade({ weightedScore: 50, recuperatorio: 65, segunda: 55 }),
    ).toEqual({ score: 65, status: ModuleGradeStatus.FAILED });
  });

  it('el tope sigue la nota mínima de aprobación del programa (no un 71 fijo)', async () => {
    // Programa con mínimo 60: un recuperatorio de 85 figura 60 (aprobado)…
    expect(
      await finalGrade({ weightedScore: 40, recuperatorio: 85, passing: 60 }),
    ).toEqual({ score: 60, status: ModuleGradeStatus.PASSED });
    // …y con mínimo 80, un recuperatorio de 85 figura 80.
    expect(
      await finalGrade({ weightedScore: 40, recuperatorio: 85, passing: 80 }),
    ).toEqual({ score: 80, status: ModuleGradeStatus.PASSED });
  });

  it('mantiene En curso si faltan notas y el módulo sigue activo', async () => {
    expect(
      await finalGrade({
        weightedScore: 90,
        includeWeightedSubmission: false,
        moduleStatus: ModuleStatus.ACTIVE,
      }),
    ).toEqual({ score: 0, status: ModuleGradeStatus.IN_PROGRESS });
  });

  it('finaliza como Reprobado si faltan notas pero el módulo ya concluyó', async () => {
    expect(
      await finalGrade({
        weightedScore: 90,
        includeWeightedSubmission: false,
        moduleStatus: ModuleStatus.FINISHED,
      }),
    ).toEqual({ score: 0, status: ModuleGradeStatus.FAILED });
  });

  it('finaliza en cero también sin actividades ponderadas al concluir', async () => {
    expect(
      await finalGrade({
        weightedScore: 0,
        weight: 0,
        includeWeightedSubmission: false,
        moduleStatus: ModuleStatus.FINISHED,
      }),
    ).toEqual({ score: 0, status: ModuleGradeStatus.FAILED });
  });
});

describe('GradingService.completeFinishedGrades', () => {
  it('persiste cero para un inscrito sin notas históricas y lo habilita para recuperatorio', async () => {
    let saved: {
      studentId: string;
      finalScore: Prisma.Decimal;
      status: ModuleGradeStatus;
    } | null = null;
    const upsert = jest
      .fn()
      .mockImplementation(
        ({ create }: { create: NonNullable<typeof saved> }) => {
          saved = create;
          return Promise.resolve(create);
        },
      );
    const prisma = {
      courseModule: {
        findMany: jest.fn().mockImplementation(() =>
          Promise.resolve([
            {
              id: 'module',
              course: { enrollments: [{ studentId: 'student' }] },
              grades: saved ? [saved] : [],
            },
          ]),
        ),
        findUnique: jest.fn().mockResolvedValue({
          status: ModuleStatus.FINISHED,
          course: { passingScore: new Prisma.Decimal(71) },
          contents: [
            {
              id: 'activity',
              maxScore: new Prisma.Decimal(100),
              weight: new Prisma.Decimal(100),
              recoveryStage: null,
            },
          ],
        }),
      },
      submission: { findMany: jest.fn().mockResolvedValue([]) },
      moduleGrade: {
        upsert,
        findMany: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve(
              saved?.status === ModuleGradeStatus.FAILED
                ? [{ studentId: saved.studentId }]
                : [],
            ),
          ),
      },
    };
    const service = new GradingService(
      prisma as unknown as PrismaService,
      {} as NotificationsService,
    );
    await expect(
      service.recoveryEligibleStudents('module', RecoveryStage.RECUPERATORIO),
    ).resolves.toEqual(['student']);
    expect(saved).toMatchObject({
      finalScore: new Prisma.Decimal(0),
      status: ModuleGradeStatus.FAILED,
    });
    await service.completeFinishedGrades({ moduleId: 'module' });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  function build() {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'finished',
        course: {
          enrollments: ['missing', 'null-grade', 'graded'].map((studentId) => ({
            studentId,
          })),
        },
        grades: [
          { studentId: 'null-grade', finalScore: null },
          { studentId: 'graded', finalScore: new Prisma.Decimal(85) },
        ],
      },
    ]);
    const service = new GradingService(
      { courseModule: { findMany } } as unknown as PrismaService,
      {} as NotificationsService,
    );
    const recompute = jest
      .spyOn(service, 'recomputeModuleGrade')
      .mockResolvedValue(undefined);
    return { service, findMany, recompute };
  }

  it('completa filas ausentes o sin nota de inscritos y conserva las ya calculadas', async () => {
    const { service, findMany, recompute } = build();
    await service.completeFinishedGrades({ moduleId: 'finished' });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'finished',
          status: ModuleStatus.FINISHED,
        }) as unknown,
      }),
    );
    expect(recompute.mock.calls).toEqual([
      ['missing', 'finished', null],
      ['null-grade', 'finished', null],
    ]);
  });

  it('recalcula todos los inscritos al concluir explícitamente un módulo', async () => {
    const { service, recompute } = build();
    await service.completeFinishedGrades({ moduleId: 'finished' }, true);
    expect(recompute).toHaveBeenCalledTimes(3);
    expect(recompute).toHaveBeenCalledWith('graded', 'finished', null);
  });

  it('limita la normalización del estudiante a sus inscripciones', async () => {
    const { service, findMany } = build();
    await service.completeFinishedGrades({ studentId: 'student' });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          course: { enrollments: { some: { studentId: 'student' } } },
        }) as unknown,
        select: expect.objectContaining({
          course: {
            select: {
              enrollments: {
                where: { studentId: 'student' },
                select: { studentId: true },
              },
            },
          },
        }) as unknown,
      }),
    );
  });
});

describe('GradingService.getModuleGradebook (estado de módulo concluido)', () => {
  it('normaliza notas históricas En curso a Aprobado/Reprobado según el mínimo', async () => {
    const student = (id: string) => ({
      id,
      firstName: id,
      lastName: 'ESTUDIANTE',
      email: `${id}@example.com`,
      phone: '70000000',
    });
    const prisma = {
      moduleTeacher: { findUnique: jest.fn().mockResolvedValue({ id: 'rel' }) },
      courseModule: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({
          id: 'module',
          name: 'Módulo',
          order: 1,
          status: ModuleStatus.FINISHED,
          course: {
            id: 'course',
            name: 'Programa',
            passingScore: new Prisma.Decimal(71),
            enrollments: [
              { student: student('aprobado') },
              { student: student('reprobado') },
            ],
          },
          contents: [
            {
              id: 'regular',
              maxScore: new Prisma.Decimal(100),
              weight: new Prisma.Decimal(100),
              isPublished: true,
              isOffline: false,
              recoveryStage: null,
            },
            {
              id: 'recovery',
              maxScore: new Prisma.Decimal(100),
              weight: new Prisma.Decimal(0),
              isPublished: true,
              isOffline: false,
              recoveryStage: RecoveryStage.RECUPERATORIO,
            },
          ],
          grades: [
            {
              studentId: 'aprobado',
              finalScore: new Prisma.Decimal(85.26),
              status: ModuleGradeStatus.IN_PROGRESS,
              observations: null,
            },
            {
              studentId: 'reprobado',
              finalScore: new Prisma.Decimal(68.42),
              status: ModuleGradeStatus.IN_PROGRESS,
              observations: null,
            },
          ],
        }),
      },
      submission: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const service = new GradingService(prisma, {} as NotificationsService);

    const result = await service.getModuleGradebook('teacher', 'module');

    expect(result.students.map((row) => row.moduleGrade?.status)).toEqual([
      ModuleGradeStatus.PASSED,
      ModuleGradeStatus.FAILED,
    ]);
    expect(result.students[0].grades.map((g) => g.score)).toEqual([0, null]);
    expect(result.students[0].grades.every((g) => g.status === null)).toBe(
      true,
    );
  });
});

describe('GradingService.removeAssignmentGrade', () => {
  function buildRemoveGrade(opts?: {
    activityType?: ActivityType;
    dueDate?: Date | null;
    moduleStatus?: ModuleStatus;
  }) {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      moduleContent: {
        findUnique: jest.fn().mockResolvedValue({
          kind: ContentKind.ACTIVITY,
          activityType: opts?.activityType ?? ActivityType.ASSIGNMENT,
          dueDate: opts?.dueDate ?? new Date(Date.now() + 60_000),
          moduleId: 'module',
        }),
      },
      moduleTeacher: { findUnique: jest.fn().mockResolvedValue({ id: 'rel' }) },
      courseModule: {
        findUnique: jest.fn().mockResolvedValue({
          status: opts?.moduleStatus ?? ModuleStatus.ACTIVE,
        }),
      },
      submission: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'submission',
          status: SubmissionStatus.GRADED,
          text: 'Mi tarea',
          fileUrl: '/files/submissions/tarea.pdf',
          submittedAt: new Date(),
        }),
        update,
        delete: jest.fn().mockResolvedValue({}),
      },
    } as unknown as PrismaService;
    const service = new GradingService(prisma, {} as NotificationsService);
    const recompute = jest
      .spyOn(service, 'recomputeModuleGrade')
      .mockResolvedValue(undefined);
    return { service, update, recompute };
  }

  it('quita nota y retroalimentación y devuelve la Tarea a Entregada', async () => {
    const { service, update, recompute } = buildRemoveGrade();

    await service.removeAssignmentGrade('teacher', 'activity', 'student');

    expect(update).toHaveBeenCalledWith({
      where: { id: 'submission' },
      data: {
        status: SubmissionStatus.SUBMITTED,
        score: null,
        feedback: null,
        gradedById: null,
        gradedAt: null,
      },
    });
    expect(recompute).toHaveBeenCalledWith('student', 'module', null);
  });

  it('rechaza quitar la nota cuando el plazo ya finalizó', async () => {
    const { service, update } = buildRemoveGrade({
      dueDate: new Date(Date.now() - 60_000),
    });

    await expect(
      service.removeAssignmentGrade('teacher', 'activity', 'student'),
    ).rejects.toThrow(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('sigue bloqueando quitar una nota en un módulo concluido', async () => {
    const { service, update } = buildRemoveGrade({
      moduleStatus: ModuleStatus.FINISHED,
    });
    await expect(
      service.removeAssignmentGrade('teacher', 'activity', 'student'),
    ).rejects.toThrow(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it('rechaza quitar la nota de otros tipos de actividad', async () => {
    const { service, update } = buildRemoveGrade({
      activityType: ActivityType.PROJECT,
    });

    await expect(
      service.removeAssignmentGrade('teacher', 'activity', 'student'),
    ).rejects.toThrow(
      'Solo se puede quitar la calificación de actividades tipo Tarea',
    );
    expect(update).not.toHaveBeenCalled();
  });
});

describe('GradingService.submitActivity (edición de Tarea)', () => {
  it.each([ModuleStatus.ACTIVE, ModuleStatus.FINISHED])(
    'rechaza reemplazar una entrega después del plazo en módulo %s',
    async (moduleStatus) => {
      const upsert = jest.fn();
      const prisma = {
        moduleContent: {
          findUnique: jest.fn().mockResolvedValue({
            kind: ContentKind.ACTIVITY,
            activityType: ActivityType.ASSIGNMENT,
            isPublished: true,
            dueDate: new Date(Date.now() - 60_000),
            module: {
              courseId: 'course',
              status: moduleStatus,
              course: { status: 'ACTIVE' },
            },
          }),
        },
        enrollment: {
          findUnique: jest.fn().mockResolvedValue({ id: 'enroll' }),
        },
        submission: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ status: SubmissionStatus.SUBMITTED }),
          upsert,
        },
      } as unknown as PrismaService;
      const service = new GradingService(prisma, {} as NotificationsService);

      await expect(
        service.submitActivity('student', 'activity', { content: 'Cambio' }),
      ).rejects.toThrow(
        moduleStatus === ModuleStatus.FINISHED
          ? 'El módulo está concluido; no se pueden realizar cambios.'
          : 'El plazo de entrega finalizó; ya no puedes modificar tu entrega',
      );
      expect(upsert).not.toHaveBeenCalled();
    },
  );
});
