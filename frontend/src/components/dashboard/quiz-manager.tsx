"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Eye,
  GripVertical,
  ListChecks,
  Loader2,
  Pencil,
  Plus,
  Save,
  Trash2,
  TriangleAlert,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import type {
  QuestionType,
  QuizAttemptsList,
  QuizEditor,
  QuizReviewQuestion,
} from "@/lib/api/me";
import { MAX_DOCUMENT_UPLOAD_MB } from "@/lib/upload-limits";
import { QuizBulkImport } from "@/components/dashboard/quiz-bulk-import";
import { cn } from "@/lib/utils";

const TYPE_LABELS: Record<QuestionType, string> = {
  SINGLE_CHOICE: "Opción múltiple (una correcta)",
  MULTIPLE_CHOICE: "Opción múltiple (varias correctas)",
  TRUE_FALSE: "Verdadero / Falso",
  SHORT_TEXT: "Respuesta corta",
  ESSAY: "Respuesta abierta (ensayo)",
  FILE: "Entrega de archivo",
};

export type EditOption = { key: string; text: string; isCorrect: boolean };
export type EditQuestion = {
  key: string;
  type: QuestionType;
  prompt: string;
  points: string;
  boolAnswer: boolean | null;
  acceptedText: string; // una respuesta aceptada por línea
  options: EditOption[];
};

let counter = 0;
const uid = () => `q-${Date.now()}-${counter++}`;

function newQuestion(): EditQuestion {
  return {
    key: uid(),
    type: "SINGLE_CHOICE",
    prompt: "",
    points: "1",
    boolAnswer: true,
    acceptedText: "",
    options: [
      { key: uid(), text: "", isCorrect: true },
      { key: uid(), text: "", isCorrect: false },
    ],
  };
}

const DRAFT_VERSION = 1;
const subscribeToMount = () => () => {};
const getMountedSnapshot = () => true;
const getServerMountedSnapshot = () => false;

type QuestionDraft = {
  version: typeof DRAFT_VERSION;
  items: EditQuestion[];
};

function editableQuestions(editor: QuizEditor): EditQuestion[] {
  return editor.questions.map((question) => ({
    key: question.id,
    type: question.type,
    prompt: question.prompt,
    points: String(question.points),
    boolAnswer: question.boolAnswer,
    acceptedText: question.acceptedAnswers.join("\n"),
    options: question.options.map((option) => ({
      key: option.id,
      text: option.text,
      isCorrect: option.isCorrect,
    })),
  }));
}

function readQuestionDraft(storageKey: string): EditQuestion[] | null {
  try {
    const parsed = JSON.parse(
      window.sessionStorage.getItem(storageKey) ?? "null",
    ) as QuestionDraft | null;
    if (
      parsed?.version !== DRAFT_VERSION ||
      !Array.isArray(parsed.items) ||
      !parsed.items.every(
        (question) =>
          question &&
          typeof question.key === "string" &&
          typeof question.prompt === "string" &&
          Array.isArray(question.options),
      )
    ) {
      return null;
    }
    return parsed.items;
  } catch {
    return null;
  }
}

function writeQuestionDraft(storageKey: string, items: EditQuestion[]) {
  try {
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify({ version: DRAFT_VERSION, items } satisfies QuestionDraft),
    );
  } catch {
    // El editor sigue funcionando aunque el navegador bloquee sessionStorage.
  }
}

function clearQuestionDraft(storageKey: string) {
  try {
    window.sessionStorage.removeItem(storageKey);
  } catch {
    // El guardado del servidor ya concluyó; no bloqueamos por almacenamiento.
  }
}

export function QuizManager({ activityId }: { activityId: string }) {
  const [tab, setTab] = useState<"questions" | "attempts">("questions");

  return (
    <section className="mt-6">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="font-heading text-lg font-semibold">Cuestionario</h2>
        <div className="ml-auto inline-flex rounded-lg border p-0.5 text-sm">
          <button
            type="button"
            onClick={() => setTab("questions")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-3 py-1",
              tab === "questions"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground",
            )}
          >
            <ListChecks className="size-4" /> Preguntas
          </button>
          <button
            type="button"
            onClick={() => setTab("attempts")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-3 py-1",
              tab === "attempts"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground",
            )}
          >
            <Users className="size-4" /> Intentos
          </button>
        </div>
      </div>
      {tab === "questions" ? (
        <QuestionBuilder activityId={activityId} />
      ) : (
        <AttemptsPanel activityId={activityId} />
      )}
    </section>
  );
}

function QuestionBuilder({ activityId }: { activityId: string }) {
  const qc = useQueryClient();
  const queryKey = ["me-quiz-editor", activityId];
  const storageKey = `quiz-question-draft:${activityId}`;
  const mounted = useSyncExternalStore(
    subscribeToMount,
    getMountedSnapshot,
    getServerMountedSnapshot,
  );
  const restoredDraft = useMemo(
    () => (mounted ? readQuestionDraft(storageKey) : null),
    [mounted, storageKey],
  );
  const [draft, setDraft] = useState<{
    items: EditQuestion[];
    dirty: boolean;
  } | null>(null);

  const { data, isLoading, isError, refetch } = useQuery<QuizEditor>({
    queryKey,
    queryFn: async () => {
      const res = await fetch(`/api/me/quiz/${activityId}/editor`);
      if (!res.ok) throw new Error("No se pudo cargar");
      return res.json();
    },
    // Recuperar el foco no debe reemplazar preguntas todavía no guardadas.
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const serverItems = useMemo(
    () => (data ? editableQuestions(data) : null),
    [data],
  );
  const locked = (data?.attemptCount ?? 0) > 0;
  const items = locked
    ? serverItems
    : (draft?.items ?? restoredDraft ?? serverItems);
  const hasUnsavedChanges = !locked && (draft?.dirty ?? restoredDraft !== null);

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [hasUnsavedChanges]);

  function replaceItems(next: EditQuestion[]) {
    setDraft({ items: next, dirty: true });
    writeQuestionDraft(storageKey, next);
  }

  const saveMut = useMutation({
    mutationFn: async (questions: EditQuestion[]) => {
      const payload = {
        questions: questions.map((q) => ({
          type: q.type,
          prompt: q.prompt.trim(),
          points: Number(q.points) || 0,
          boolAnswer: q.type === "TRUE_FALSE" ? q.boolAnswer : null,
          acceptedAnswers:
            q.type === "SHORT_TEXT"
              ? q.acceptedText
                  .split("\n")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [],
          options:
            q.type === "SINGLE_CHOICE" || q.type === "MULTIPLE_CHOICE"
              ? q.options.map((o) => ({
                  text: o.text.trim(),
                  isCorrect: o.isCorrect,
                }))
              : [],
        })),
      };
      const res = await fetch(`/api/me/quiz/${activityId}/questions`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const m = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(m.message ?? "No se pudo guardar");
      }
    },
    onSuccess: (_result, savedItems) => {
      setDraft({ items: savedItems, dirty: false });
      clearQuestionDraft(storageKey);
      toast.success("Preguntas guardadas");
      qc.invalidateQueries({ queryKey });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isError) {
    return (
      <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-6 text-sm">
        <p className="font-medium text-destructive">
          No se pudieron cargar las preguntas.
        </p>
        <p className="mt-1 text-muted-foreground">
          Verifica tu conexión e inténtalo nuevamente.
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-4"
          onClick={() => void refetch()}
        >
          Reintentar
        </Button>
      </div>
    );
  }

  if (isLoading || !data || items === null) {
    return (
      <div className="flex items-center gap-2 rounded-xl border bg-background p-6 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Cargando preguntas…
      </div>
    );
  }

  const currentItems = items;
  const assignedCents = items.reduce((sum, question) => {
    const points = Number(question.points);
    return sum + (Number.isFinite(points) && points > 0 ? Math.round(points * 100) : 0);
  }, 0);
  const remaining = (Math.round(data.activity.maxScore * 100) - assignedCents) / 100;
  const difference = Math.abs(remaining);
  const units = difference === 1 ? "punto" : "puntos";

  function update(key: string, patch: Partial<EditQuestion>) {
    replaceItems(
      currentItems.map((question) =>
        question.key === key ? { ...question, ...patch } : question,
      ),
    );
  }
  function remove(key: string) {
    replaceItems(currentItems.filter((question) => question.key !== key));
  }
  function add() {
    replaceItems([...currentItems, newQuestion()]);
  }

  return (
    <div className="space-y-3">
      {locked && (
        <p className="rounded-xl border border-amber-300/60 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
          Ya hay intentos de estudiantes: las preguntas quedaron bloqueadas para
          no invalidar las notas emitidas.
        </p>
      )}
      {hasUnsavedChanges && (
        <p
          role="status"
          className="rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-200"
        >
          Cambios sin guardar. El borrador está protegido en esta pestaña y no
          se perderá al cambiar de ventana o recargar la página.
        </p>
      )}
      {items.length === 0 && (
        <p className="rounded-xl border border-dashed bg-muted/20 px-6 py-8 text-center text-sm text-muted-foreground">
          Aún no hay preguntas. Agrega la primera.
        </p>
      )}

      <fieldset disabled={locked} className="min-w-0 disabled:opacity-70">
        <ol className="space-y-3">
          {items.map((q, i) => (
            <li key={q.key} className="rounded-xl border bg-background p-4">
              <div className="flex items-center gap-2">
                <GripVertical className="size-4 text-muted-foreground" />
                <span className="text-sm font-medium">Pregunta {i + 1}</span>
                <select
                  value={q.type}
                  onChange={(e) =>
                    update(q.key, { type: e.target.value as QuestionType })
                  }
                  className="ml-auto h-8 rounded-lg border bg-background px-2 text-sm"
                >
                  {Object.entries(TYPE_LABELS).map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => remove(q.key)}
                  className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  aria-label="Eliminar pregunta"
                >
                  <Trash2 className="size-4" />
                </button>
              </div>

              <Textarea
                value={q.prompt}
                onChange={(e) => update(q.key, { prompt: e.target.value })}
                placeholder="Enunciado de la pregunta…"
                className="mt-2 min-h-16 bg-background"
              />

              <div className="mt-2 flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Puntaje</span>
                <Input
                  type="number"
                  min={0}
                  value={q.points}
                  onChange={(e) => update(q.key, { points: e.target.value })}
                  className="h-8 w-24"
                />
              </div>

              {/* Editor según tipo */}
              <div className="mt-3">
                {(q.type === "SINGLE_CHOICE" ||
                  q.type === "MULTIPLE_CHOICE") && (
                  <OptionsEditor
                    question={q}
                    onChange={(patch) => update(q.key, patch)}
                  />
                )}

                {q.type === "TRUE_FALSE" && (
                  <div className="flex gap-2 text-sm">
                    {[
                      { label: "Verdadero", value: true },
                      { label: "Falso", value: false },
                    ].map((opt) => (
                      <label
                        key={opt.label}
                        className={cn(
                          "inline-flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5",
                          q.boolAnswer === opt.value
                            ? "border-primary bg-primary/5"
                            : "",
                        )}
                      >
                        <input
                          type="radio"
                          name={`tf-${q.key}`}
                          checked={q.boolAnswer === opt.value}
                          onChange={() =>
                            update(q.key, { boolAnswer: opt.value })
                          }
                          className="size-4 accent-primary"
                        />
                        {opt.label}
                      </label>
                    ))}
                  </div>
                )}

                {q.type === "SHORT_TEXT" && (
                  <div>
                    <span className="text-xs text-muted-foreground">
                      Respuestas aceptadas (una por línea; sin distinguir
                      mayúsculas/acentos)
                    </span>
                    <Textarea
                      value={q.acceptedText}
                      onChange={(e) =>
                        update(q.key, { acceptedText: e.target.value })
                      }
                      placeholder={"respuesta 1\nrespuesta 2"}
                      className="mt-1 min-h-16 bg-background"
                    />
                  </div>
                )}

                {q.type === "ESSAY" && (
                  <p className="text-xs text-muted-foreground">
                    Respuesta abierta: la corriges tú en la pestaña “Intentos”.
                  </p>
                )}

                {q.type === "FILE" && (
                  <p className="text-xs text-muted-foreground">
                    El estudiante adjuntará un PDF, Word u otro documento de
                    hasta {MAX_DOCUMENT_UPLOAD_MB} MB. Lo descargarás y
                    calificarás en la pestaña “Intentos”.
                  </p>
                )}
              </div>
            </li>
          ))}
        </ol>
      </fieldset>

      {!locked && (
        <p
          role="status"
          aria-atomic="true"
          className={cn(
            "rounded-xl border px-4 py-3 text-sm tabular-nums",
            remaining === 0
              ? "border-border bg-muted/30 text-foreground"
              : "border-amber-300/60 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
          )}
        >
          <strong>
            {remaining > 0
              ? `${difference === 1 ? "Falta" : "Faltan"} ${difference} ${units} por asignar.`
              : remaining < 0
                ? `El puntaje supera el máximo por ${difference} ${units}.`
                : "Puntaje completo."}
          </strong>{" "}
          Puntaje asignado: {assignedCents / 100} de {data.activity.maxScore}.
        </p>
      )}
      {!locked && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={add}>
              <Plus className="size-4" /> Agregar pregunta
            </Button>
            <QuizBulkImport
              onImport={(questions) => replaceItems([...items, ...questions])}
            />
          </div>
          <Button
            type="button"
            size="sm"
            disabled={saveMut.isPending}
            onClick={() => saveMut.mutate(items)}
          >
            {saveMut.isPending ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Save className="size-4" />
            )}
            Guardar preguntas
          </Button>
        </div>
      )}
    </div>
  );
}

function OptionsEditor({
  question,
  onChange,
}: {
  question: EditQuestion;
  onChange: (patch: Partial<EditQuestion>) => void;
}) {
  const multiple = question.type === "MULTIPLE_CHOICE";

  function setOption(key: string, patch: Partial<EditOption>) {
    onChange({
      options: question.options.map((o) =>
        o.key === key ? { ...o, ...patch } : o,
      ),
    });
  }
  function pickCorrect(key: string) {
    onChange({
      options: question.options.map((o) => ({
        ...o,
        isCorrect: multiple ? o.isCorrect : o.key === key,
      })),
    });
  }

  return (
    <div className="space-y-1.5">
      {question.options.map((o) => (
        <div key={o.key} className="flex items-center gap-2">
          <input
            type={multiple ? "checkbox" : "radio"}
            name={`opt-${question.key}`}
            checked={o.isCorrect}
            onChange={() =>
              multiple
                ? setOption(o.key, { isCorrect: !o.isCorrect })
                : pickCorrect(o.key)
            }
            className="size-4 accent-primary"
            aria-label="Correcta"
          />
          <Input
            value={o.text}
            onChange={(e) => setOption(o.key, { text: e.target.value })}
            placeholder="Texto de la opción"
            className="h-8"
          />
          <button
            type="button"
            onClick={() =>
              onChange({
                options: question.options.filter((x) => x.key !== o.key),
              })
            }
            className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            aria-label="Quitar opción"
          >
            <Trash2 className="size-3.5" />
          </button>
        </div>
      ))}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={() =>
          onChange({
            options: [
              ...question.options,
              { key: uid(), text: "", isCorrect: false },
            ],
          })
        }
      >
        <Plus className="size-3.5" /> Opción
      </Button>
    </div>
  );
}

function AttemptsPanel({ activityId }: { activityId: string }) {
  const { data, isLoading, isError, refetch } = useQuery<QuizAttemptsList>({
    queryKey: ["me-quiz-attempts", activityId],
    queryFn: async () => {
      const res = await fetch(`/api/me/quiz/${activityId}/attempts`);
      if (!res.ok) throw new Error("No se pudo cargar");
      return res.json();
    },
  });

  if (isError) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive"
      >
        <span>No se pudieron cargar los intentos.</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => void refetch()}
        >
          Reintentar
        </Button>
      </div>
    );
  }

  if (isLoading || !data) {
    return (
      <div className="space-y-2" aria-label="Cargando intentos">
        {[0, 1, 2].map((item) => (
          <Skeleton key={item} className="h-16 w-full rounded-xl" />
        ))}
      </div>
    );
  }

  if (data.attempts.length === 0) {
    return (
      <p className="rounded-xl border border-dashed bg-muted/20 px-6 py-8 text-center text-sm text-muted-foreground">
        Ningún estudiante ha rendido todavía.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {!data.activity.canDeleteAttempts && (
        <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
          El módulo está concluido. Para habilitar otro intento de esta
          actividad, primero vuelve a marcar el módulo como activo.
        </p>
      )}
      <ul className="space-y-2">
        {data.attempts.map((a) => (
          <AttemptRow
            key={a.attemptId}
            activityId={activityId}
            attemptId={a.attemptId}
            name={`${a.student.lastName} ${a.student.firstName}`}
            status={a.status}
            score={a.totalScore}
            maxScore={data.activity.maxScore}
            attemptCount={a.attemptCount}
            canDelete={data.activity.canDeleteAttempts}
          />
        ))}
      </ul>
    </div>
  );
}

function AttemptRow({
  activityId,
  attemptId,
  name,
  status,
  score,
  maxScore,
  attemptCount,
  canDelete,
}: {
  activityId: string;
  attemptId: string;
  name: string;
  status: "IN_PROGRESS" | "SUBMITTED" | "GRADED";
  score: number | null;
  maxScore: number;
  attemptCount: number;
  canDelete: boolean;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [grades, setGrades] = useState<Record<string, string>>({});

  const { data, isLoading } = useQuery<{
    activity: { id: string; title: string };
    review: QuizReviewQuestion[];
  }>({
    queryKey: ["me-quiz-attempt", attemptId],
    queryFn: async () => {
      const res = await fetch(`/api/me/quiz/attempts/${attemptId}`);
      if (!res.ok) throw new Error("No se pudo cargar el intento");
      return res.json();
    },
    enabled: open,
  });

  const gradeMut = useMutation({
    mutationFn: async () => {
      const manualQuestions = (data?.review ?? []).filter(
        (q) => q.type === "ESSAY" || q.type === "FILE",
      );
      const payload = {
        grades: manualQuestions.map((q, index) => {
          const existing = q.answer?.pointsAwarded ?? 0;
          const raw = grades[q.id];
          const percentage = raw === undefined
            ? (q.points > 0 ? (existing / q.points) * 100 : 0)
            : Number(raw);
          if (raw === "" || !Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
            throw new Error(`La nota de la pregunta ${index + 1} debe estar entre 0 y 100`);
          }
          return {
            questionId: q.id,
            points: Math.round((percentage / 100) * q.points * 100) / 100,
          };
        }),
      };
      const res = await fetch(
        `/api/me/quiz/attempts/${attemptId}/grade-essays`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        const m = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(m.message ?? "No se pudo guardar");
      }
    },
    onSuccess: () => {
      toast.success("Respuestas calificadas");
      setOpen(false);
      qc.invalidateQueries({ queryKey: ["me-quiz-attempts", activityId] });
      qc.invalidateQueries({ queryKey: ["me-quiz-attempt", attemptId] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteMut = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/me/quiz/attempts/${attemptId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          message?: string | string[];
        };
        const message = Array.isArray(body.message)
          ? body.message.join(". ")
          : body.message;
        throw new Error(message ?? "No se pudo borrar el intento");
      }
      return res.json() as Promise<{
        success: true;
        deletedAttempts: number;
      }>;
    },
    onSuccess: () => {
      toast.success(
        "Intento borrado. El estudiante puede comenzar nuevamente.",
      );
      setDeleteOpen(false);
      setOpen(false);
      qc.removeQueries({ queryKey: ["me-quiz-attempt", attemptId] });
      void Promise.all([
        qc.invalidateQueries({
          queryKey: ["me-quiz-attempts", activityId],
        }),
        qc.invalidateQueries({ queryKey: ["me-quiz-editor", activityId] }),
      ]);
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const statusMeta = {
    IN_PROGRESS: { label: "En curso", cls: "bg-muted text-muted-foreground" },
    SUBMITTED: {
      label: "Por corregir",
      cls: "bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
    },
    GRADED: {
      label: "Calificado",
      cls: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
    },
  }[status];

  const manualQuestions = (data?.review ?? []).filter(
    (q) => q.type === "ESSAY" || q.type === "FILE",
  );

  return (
    <li className="flex flex-wrap items-center gap-3 rounded-xl border bg-background p-3">
      <span className="min-w-40 text-sm font-medium">{name}</span>
      <span
        className={cn(
          "rounded-full px-2 py-0.5 text-[0.65rem] font-semibold",
          statusMeta.cls,
        )}
      >
        {statusMeta.label}
      </span>
      <span className="ml-auto text-sm tabular-nums text-muted-foreground">
        {score != null ? `${score} / ${maxScore}` : "—"}
      </span>
      {status !== "IN_PROGRESS" &&
        (status === "SUBMITTED" ? (
          <Button
            type="button"
            size="sm"
            className="bg-amber-600 text-white hover:bg-amber-700"
            onClick={() => setOpen(true)}
          >
            <Pencil className="size-4" /> Corregir
          </Button>
        ) : (
          <Button type="button" size="sm" onClick={() => setOpen(true)}>
            <Eye className="size-4" /> Ver
          </Button>
        ))}
      {canDelete && (
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={deleteMut.isPending}
          onClick={() => setDeleteOpen(true)}
        >
          <Trash2 className="size-4" aria-hidden="true" />
          Borrar intento
        </Button>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{name}</DialogTitle>
            <DialogDescription>
              Respuestas del estudiante —{" "}
              {score != null ? `${score} / ${maxScore}` : "sin calificar"}
              {status === "SUBMITTED" && " · pendiente de corrección manual"}
            </DialogDescription>
          </DialogHeader>

          {isLoading || !data ? (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Cargando…
            </p>
          ) : (
            <div className="space-y-3">
              {data.review.map((q, i) => (
                <div key={q.id} className="rounded-lg border p-3 text-sm">
                  <p className="font-medium">
                    {i + 1}. {q.prompt}{" "}
                    <span className="text-xs text-muted-foreground">
                      ({q.points} pt{q.points === 1 ? "" : "s"})
                    </span>
                  </p>
                  {q.type === "ESSAY" || q.type === "FILE" ? (
                    <div className="mt-1.5">
                      {q.type === "ESSAY" ? (
                        <p className="rounded bg-muted/40 px-3 py-2 whitespace-pre-wrap text-foreground/80">
                          {q.answer?.textValue || "(sin respuesta)"}
                        </p>
                      ) : q.answer?.fileUrl ? (
                        <a
                          href={q.answer.fileUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-2 rounded-lg border border-sky-500/25 bg-sky-500/5 px-3 py-2 font-medium text-sky-700 transition-colors hover:border-sky-500/50 hover:bg-sky-500/10 dark:text-sky-300"
                        >
                          <Eye className="size-4 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">
                            {q.answer.fileName ?? "Abrir archivo entregado"}
                          </span>
                          <span className="text-xs font-normal text-muted-foreground">
                            Abrir
                          </span>
                        </a>
                      ) : (
                        <p className="rounded bg-muted/40 px-3 py-2 text-muted-foreground">
                          (sin archivo entregado)
                        </p>
                      )}
                      <div className="mt-2 flex items-center gap-2">
                        <span className="text-xs text-muted-foreground">
                          Nota
                        </span>
                        <Input
                          type="number"
                          min={0}
                          max={100}
                          step="0.01"
                          aria-label={`Nota sobre 100 de la pregunta ${i + 1}`}
                          // Controlado (no defaultValue): el modal carga las
                          // respuestas async, y un defaultValue que cambia tras
                          // montarse dispara el warning de Base UI (uncontrolled
                          // → controlled). El valor inicial es el puntaje ya
                          // asignado; luego lo gobierna `grades`.
                          value={
                            grades[q.id] ?? String(
                              q.points > 0
                                ? Math.round(((q.answer?.pointsAwarded ?? 0) / q.points) * 10000) / 100
                                : 0,
                            )
                          }
                          onChange={(e) =>
                            setGrades((prev) => ({
                              ...prev,
                              [q.id]: e.target.value,
                            }))
                          }
                          className="h-8 w-24"
                        />
                        <span className="text-xs text-muted-foreground">
                          / 100
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Equivale a {q.points} {q.points === 1 ? "punto" : "puntos"} de esta pregunta.
                      </p>
                    </div>
                  ) : (
                    <p
                      className={cn(
                        "mt-1 inline-flex items-center gap-1 text-xs",
                        q.answer?.isCorrect
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-muted-foreground",
                      )}
                    >
                      <CheckCircle2 className="size-3.5" />
                      {q.answer?.pointsAwarded ?? 0}/{q.points} pts
                    </p>
                  )}
                </div>
              ))}

              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setOpen(false)}
                >
                  Cerrar
                </Button>
                {manualQuestions.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={gradeMut.isPending}
                    onClick={() => gradeMut.mutate()}
                  >
                    {gradeMut.isPending ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Save className="size-4" />
                    )}
                    Guardar calificación
                  </Button>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteOpen}
        onOpenChange={(next) => {
          if (!deleteMut.isPending) setDeleteOpen(next);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <TriangleAlert aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>¿Borrar el intento de {name}?</AlertDialogTitle>
            <AlertDialogDescription>
              {attemptCount === 1
                ? "Se eliminarán el intento, sus respuestas, archivos y la nota asociada."
                : `Se eliminarán los ${attemptCount} intentos, sus respuestas, archivos y la nota asociada.`}{" "}
              El estudiante podrá comenzar desde cero mientras la actividad siga
              disponible. Esta acción no se puede deshacer.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMut.isPending}>
              Cancelar
            </AlertDialogCancel>
            <AlertDialogAction
              type="button"
              variant="destructive"
              disabled={deleteMut.isPending}
              onClick={() => deleteMut.mutate()}
            >
              {deleteMut.isPending ? (
                <>
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  Borrando…
                </>
              ) : (
                <>
                  <Trash2 className="size-4" aria-hidden="true" />
                  Borrar y habilitar
                </>
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}
