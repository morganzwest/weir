// Settings > General form state after a server refresh (T7.9, D-159, D-168). Other cards on the
// page (Require two-factor, Single sign-on) also update the organisations row, which moves its
// `updatedAt`; the form must pick that up or its next "Save" is a false "someone else changed
// these settings" conflict. A real change to the name or time zone by someone else must still
// be reported as a conflict when the person has unsaved edits.

export interface GeneralSnapshot {
  name: string;
  timeZone: string;
  updatedAt: string;
}

export interface GeneralFormState<T extends GeneralSnapshot> {
  /** The values the form was loaded with (sent back as `expectedUpdatedAt`). */
  general: T;
  /** What is in the inputs. */
  name: string;
  timeZone: string;
}

/** The form state after the server sent `fresh`; the same object when nothing needs to change. */
export function syncGeneralForm<T extends GeneralSnapshot>(
  state: GeneralFormState<T>,
  fresh: T,
): GeneralFormState<T> {
  if (fresh.updatedAt === state.general.updatedAt) return state;
  const edited = state.name !== state.general.name || state.timeZone !== state.general.timeZone;
  if (!edited) return { general: fresh, name: fresh.name, timeZone: fresh.timeZone };
  const sameFields = fresh.name === state.general.name && fresh.timeZone === state.general.timeZone;
  // Only another card's change: keep the edits, adopt the new version.
  if (sameFields) return { ...state, general: fresh };
  // Someone else changed the name or time zone: keep the old version so Save reports it.
  return state;
}
