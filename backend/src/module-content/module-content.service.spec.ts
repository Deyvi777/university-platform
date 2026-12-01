import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { ModuleStatus, Prisma, RecoveryStage, Role } from '@prisma/client';
import { GradingService } from '../grading/grading.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { ModuleContentService } from './module-content.service';

describe('ModuleContentService: habilitar recuperación al concluir', () => {
  function build(
    opts: {
      role?: Role;
      status?: ModuleStatus;
      hasRecovery?: boolean;
      duplicate?: boolean;
    } = {},
  ) {
    const role = opts.role ?? Role.PROFESSOR;
    const prisma = {
      moduleTeacher: {
        findUnique: jest
          .fn()
          .mockResolvedValue(
            role === Role.PROFESSOR ? { id: 'assigned' } : null,
          ),
      },
      user: { findUnique: jest.fn().mockResolvedValue({ role }) },
      courseModule: {
        findUnique: jest.fn().mockResolvedValue({
          status: opts.status ?? ModuleStatus.FINISHED,
          name: 'Módulo',
          courseId: 'course',
          course: { passingScore: 71 },
        }),
      },
      moduleContent: {
        findFirst: jest
          .fn()
          .mockImplementation(
            ({ where }: { where: { recoveryStage?: RecoveryStage } }) =>
              Promise.resolve(
                opts.duplicate ||
                  (opts.hasRecovery &&
                    where.recoveryStage === RecoveryStage.RECUPERATORIO)
                  ? { id: 'existing' }
                  : null,
              ),
          ),
        create: jest
          .fn()
          .mockImplementation(
            ({ data }: { data: Prisma.ModuleContentUncheckedCreateInput }) =>
              Promise.resolve({ id: 'exam', ...data }),
          ),
      },
    };
    const grading = {
      recoveryEligibleStudents: jest.fn().mockResolvedValue(['failed-student']),
    };
    const notifications = { createMany: jest.fn().mockResolvedValue([]) };
    const service = new ModuleContentService(
      prisma as unknown as PrismaService,
      notifications as unknown as NotificationsService,
      grading as unknown as GradingService,
      {} as StorageService,
    );
    const create = (stage: RecoveryStage) =>
      service.createContent('teacher', 'module', {
        kind: 'ACTIVITY',
        activityType: 'EXAM',
        title: 'Recuperación',
        recoveryStage: stage,
        maxScore: 100,
        weight: 0,
        isPublished: true,
      });
    return { create, prisma, grading, notifications };
  }

  it.each([Role.PROFESSOR, Role.ADMIN])(
    'permite al %s habilitar recuperatorio en FINISHED',
    async (role) => {
      const { create, notifications, grading } = build({ role });
      await expect(create(RecoveryStage.RECUPERATORIO)).resolves.toMatchObject({
        recoveryStage: RecoveryStage.RECUPERATORIO,
      });
      expect(grading.recoveryEligibleStudents).toHaveBeenCalledWith(
        'module',
        RecoveryStage.RECUPERATORIO,
      );
      expect(notifications.createMany).toHaveBeenCalledWith([
        expect.objectContaining({ userId: 'failed-student' }),
      ]);
    },
  );

  it('permite al ADMIN habilitar segunda instancia si existe recuperatorio', async () => {
    const { create } = build({ role: Role.ADMIN, hasRecovery: true });
    await expect(
      create(RecoveryStage.SEGUNDA_INSTANCIA),
    ).resolves.toMatchObject({
      recoveryStage: RecoveryStage.SEGUNDA_INSTANCIA,
    });
  });

  it('reserva la segunda instancia al ADMIN', async () => {
    const { create, prisma } = build({ hasRecovery: true });
    await expect(create(RecoveryStage.SEGUNDA_INSTANCIA)).rejects.toThrow(
      ForbiddenException,
    );
    expect(prisma.moduleContent.create).not.toHaveBeenCalled();
  });

  it('exige un recuperatorio previo a la segunda instancia', async () => {
    const { create, prisma } = build({ role: Role.ADMIN });
    await expect(create(RecoveryStage.SEGUNDA_INSTANCIA)).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.moduleContent.create).not.toHaveBeenCalled();
  });

  it.each([RecoveryStage.RECUPERATORIO, RecoveryStage.SEGUNDA_INSTANCIA])(
    'bloquea %s antes del cierre y evita duplicar etapas',
    async (stage) => {
      const active = build({
        role: Role.ADMIN,
        status: ModuleStatus.ACTIVE,
        hasRecovery: true,
      });
      await expect(active.create(stage)).rejects.toThrow(BadRequestException);
      expect(active.prisma.moduleContent.create).not.toHaveBeenCalled();
      const duplicate = build({ role: Role.ADMIN, duplicate: true });
      await expect(duplicate.create(stage)).rejects.toThrow(ConflictException);
      expect(duplicate.prisma.moduleContent.create).not.toHaveBeenCalled();
    },
  );
});
