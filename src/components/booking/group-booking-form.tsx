"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { format } from "date-fns";
import { CalendarIcon, Info, Loader2, Minus, Plus, Users } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Card } from "@/components/ui/card";
import { StaffAvatar } from "@/components/staff-avatar";
import { cn, isSlotInPast, slotCutoffLabel, slotStartLabel } from "@/lib/utils";
import { phoneSchema } from "@/lib/validations/booking";
import {
  cancelPendingGroup,
  createGroupBooking,
  createGroupBookingOrder,
  getTakenArtistsForDate,
} from "@/lib/actions/booking";
import { PaySecureScreen } from "@/components/booking/pay-secure-screen";
import { redirectToCheckout } from "@/lib/cashfree-checkout";
import { BookingSteps } from "@/components/booking/booking-steps";
import type { ServiceOption, BranchOption, StaffOption } from "@/lib/catalog";
import {
  GROUP_MAX_PEOPLE,
  GROUP_MIN_PEOPLE,
  PAYING_HOLD_MINUTES,
  PENDING_HOLD_MINUTES,
} from "@/lib/salon-data";

type Props = {
  services: ServiceOption[];
  timeSlots: string[];
  branches: BranchOption[];
  staff: StaffOption[];
  bookingFee: number;
  /** Rendered above the form (the "Just me / Group" switch). */
  modeToggle: React.ReactNode;
};

/**
 * One person. `slot` is their session: the group's chosen time, or — for people
 * beyond the artists free then — a later session with the next free artist.
 * `staff` "" = not chosen yet.
 */
type Member = { service: string; staff: string; slot: string };

/** A bookable (later session, artist) pair offered to people who don't fit the chosen time. */
type LaterOption = { slot: string; name: string; photoUrl: string | null; storeNumber: string | null };
const optionKey = (slot: string, name: string) => `${slot}|${name}`;

type PendingGroup = {
  paymentId: string;
  amount: number;
  orderId?: string;
  summary: {
    date: string;
    slot: string;
    branch: string;
    people: { label: string; service: string; staff: string; slot: string }[];
  };
  createdAt: number;
  holdExpiresAt?: number;
};

export const PENDING_GROUP_KEY = "rashi:pending-group";

/** True if a group payment is waiting in this browser (used to open group mode on load). */
export function hasPendingGroup(): boolean {
  try {
    const raw = localStorage.getItem(PENDING_GROUP_KEY);
    if (!raw) return false;
    const saved = JSON.parse(raw) as PendingGroup;
    const expiresAt =
      saved.holdExpiresAt ?? (saved.createdAt ?? 0) + PENDING_HOLD_MINUTES * 60 * 1000;
    return Date.now() < expiresAt;
  } catch {
    return false;
  }
}

function personLabel(i: number): string {
  return i === 0 ? "You" : `Guest ${i + 1}`;
}

export function GroupBookingForm({ services, timeSlots, branches, staff, bookingFee, modeToggle }: Props) {
  const [clientName, setClientName] = useState("");
  const [phone, setPhone] = useState("");
  const [branch, setBranch] = useState("");
  const [apptDate, setApptDate] = useState<Date | undefined>(undefined);
  const [slot, setSlot] = useState("");
  const [specialRequests, setSpecialRequests] = useState("");
  const [members, setMembers] = useState<Member[]>(() =>
    Array.from({ length: GROUP_MIN_PEOPLE }, () => ({ service: "", staff: "", slot: "" })),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});

  const [taken, setTaken] = useState<Record<string, string[]>>({});
  const [loadingTaken, setLoadingTaken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [pending, setPending] = useState<PendingGroup | null>(null);
  const [restoring, setRestoring] = useState(true);

  // Restore an in-flight group payment (same rules as the single-booking form).
  useEffect(() => {
    try {
      const raw = localStorage.getItem(PENDING_GROUP_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as PendingGroup;
      const expiresAt =
        saved.holdExpiresAt ?? (saved.createdAt ?? 0) + PENDING_HOLD_MINUTES * 60 * 1000;
      if (Date.now() < expiresAt) setPending(saved);
      else localStorage.removeItem(PENDING_GROUP_KEY);
    } catch {
      /* ignore malformed storage */
    } finally {
      setRestoring(false);
    }
  }, []);

  const persistPending = useCallback((p: PendingGroup | null) => {
    setPending(p);
    try {
      if (p) localStorage.setItem(PENDING_GROUP_KEY, JSON.stringify(p));
      else localStorage.removeItem(PENDING_GROUP_KEY);
    } catch {
      /* storage may be unavailable */
    }
  }, []);

  const releasePending = useCallback(() => {
    if (pending) void cancelPendingGroup({ paymentId: pending.paymentId });
    persistPending(null);
  }, [pending, persistPending]);

  const apptDateStr = useMemo(() => (apptDate ? format(apptDate, "yyyy-MM-dd") : null), [apptDate]);
  const apptDow = apptDate ? apptDate.getDay() : null;

  // Who already holds which slot on this branch + date. Refreshed on return to the tab.
  useEffect(() => {
    if (!branch || !apptDateStr) {
      setTaken({});
      return;
    }
    let active = true;
    const load = (spinner: boolean) => {
      if (spinner) setLoadingTaken(true);
      getTakenArtistsForDate({
        branch: branch as Parameters<typeof getTakenArtistsForDate>[0]["branch"],
        appointment_date: apptDateStr,
      })
        .then((res) => {
          if (active) setTaken(res.taken);
        })
        .catch(() => {
          if (active) setTaken({});
        })
        .finally(() => {
          if (active && spinner) setLoadingTaken(false);
        });
    };
    load(true);
    const onVisible = () => {
      if (document.visibilityState === "visible") load(false);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [branch, apptDateStr]);

  // Branch artists working this date (weekly schedule minus dated days off).
  const workingStaff = useMemo(() => {
    if (!branch || apptDow === null || !apptDateStr) return [] as StaffOption[];
    return staff.filter(
      (s) =>
        s.branch === branch &&
        (s.schedule[apptDow]?.length ?? 0) > 0 &&
        !s.daysOff.includes(apptDateStr),
    );
  }, [branch, staff, apptDow, apptDateStr]);

  /** Free artists for a slot: scheduled for it and not already holding it. */
  const freeFor = useCallback(
    (t: string) => {
      const busy = new Set((taken[t] ?? []).map((n) => n.toLowerCase()));
      return workingStaff.filter(
        (s) => (s.schedule[apptDow ?? -1] ?? []).includes(t) && !busy.has(s.name.toLowerCase()),
      );
    },
    [taken, workingStaff, apptDow],
  );

  // Slots any artist at this branch works on this weekday.
  const branchSlots = useMemo(() => {
    if (apptDow === null) return [] as string[];
    const worked = new Set(workingStaff.flatMap((s) => s.schedule[apptDow] ?? []));
    return timeSlots.filter((t) => worked.has(t));
  }, [timeSlots, workingStaff, apptDow]);

  const freeArtists = useMemo(() => (slot ? freeFor(slot) : []), [slot, freeFor]);
  const freeNames = useMemo(() => new Set(freeArtists.map((s) => s.name)), [freeArtists]);

  const people = members.length;
  const total = people * bookingFee;
  /** How many people fit in the chosen time; the rest go to later sessions. */
  const mainCount = Math.min(people, freeArtists.length);
  const laterCount = people - mainCount;

  // Every (later session, free artist) pair the same day, earliest first.
  const laterOptions = useMemo(() => {
    if (!slot || !apptDateStr) return [] as LaterOption[];
    const from = branchSlots.indexOf(slot);
    const out: LaterOption[] = [];
    for (const t of branchSlots.slice(from + 1)) {
      if (isSlotInPast(apptDateStr, t) || slotCutoffLabel(apptDateStr, t)) continue;
      for (const s of freeFor(t)) {
        out.push({ slot: t, name: s.name, photoUrl: s.photoUrl, storeNumber: s.storeNumber });
      }
    }
    return out;
  }, [slot, apptDateStr, branchSlots, freeFor]);
  const laterSig = laterOptions.map((o) => optionKey(o.slot, o.name)).join(";;");

  // Keep every row consistent with live availability:
  //  - rows that fit the chosen time drop an artist who stopped being free;
  //  - the rest are booked with the next free artist in a later session,
  //    keeping a customer's own later pick while it's still valid.
  useEffect(() => {
    const laterKeys = laterSig ? laterSig.split(";;") : [];
    setMembers((prev) => {
      let changed = false;
      const next = prev.map((m) => ({ ...m }));
      const seenMain = new Set<string>();
      for (let i = 0; i < Math.min(mainCount, next.length); i++) {
        const m = next[i];
        if (m.slot !== slot) {
          m.slot = slot;
          changed = true;
        }
        if (m.staff && (!freeNames.has(m.staff) || seenMain.has(m.staff))) {
          m.staff = "";
          changed = true;
        }
        if (m.staff) seenMain.add(m.staff);
      }
      const used = new Set<string>();
      const needs: number[] = [];
      for (let i = mainCount; i < next.length; i++) {
        const k = optionKey(next[i].slot, next[i].staff);
        if (next[i].staff && laterKeys.includes(k) && !used.has(k)) used.add(k);
        else needs.push(i);
      }
      for (const i of needs) {
        const k = laterKeys.find((x) => !used.has(x));
        const [ns, nn] = k ? k.split("|") : ["", ""];
        if (k) used.add(k);
        if (next[i].slot !== ns || next[i].staff !== nn) {
          next[i].slot = ns;
          next[i].staff = nn;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [slot, freeNames, mainCount, laterSig, people]);

  /** People who couldn't be placed in any later session today. */
  const unplaced = slot ? members.slice(mainCount).filter((m) => !m.staff).length : 0;

  function updateMember(i: number, patch: Partial<Member>) {
    setMembers((prev) => prev.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  }

  function validate(): boolean {
    const e: Record<string, string> = {};
    if (!clientName.trim()) e.client_name = "Please enter your name";
    const ph = phoneSchema.safeParse(phone);
    if (!ph.success) e.phone = ph.error.issues[0]?.message ?? "Enter a valid phone number";
    if (!branch) e.branch = "Choose branch";
    if (!apptDate) e.appointment_date = "Pick a date";
    if (!slot) e.time_slot = "Pick a time slot";
    members.forEach((m, i) => {
      if (!m.service) e[`m${i}.service`] = "Choose a service";
      if (!m.staff || !m.slot) e[`m${i}.staff`] = "Choose an artist";
    });
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  async function onSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    if (!validate() || !apptDate || !apptDateStr) return;
    setSubmitting(true);
    try {
      const res = await createGroupBooking({
        client_name: clientName.trim(),
        phone,
        branch: branch as Parameters<typeof createGroupBooking>[0]["branch"],
        appointment_date: apptDateStr,
        time_slot: slot,
        special_requests: specialRequests.trim() || null,
        members: members.map((m) => ({
          service: m.service,
          staff_name: m.staff,
          time_slot: m.slot,
        })),
      });
      if (!res.ok) {
        toast.error(res.error);
        const r = await getTakenArtistsForDate({
          branch: branch as Parameters<typeof getTakenArtistsForDate>[0]["branch"],
          appointment_date: apptDateStr,
        });
        setTaken(r.taken);
        return;
      }
      persistPending({
        paymentId: res.paymentId,
        amount: res.amount,
        createdAt: Date.now(),
        summary: {
          date: format(apptDate, "PPP"),
          slot,
          branch,
          people: members.map((m, i) => ({
            label: personLabel(i),
            service: m.service,
            staff: m.staff,
            slot: m.slot,
          })),
        },
      });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setSubmitting(false);
    }
  }

  const payNow = useCallback(async () => {
    if (!pending) return;
    const res = await createGroupBookingOrder({ paymentId: pending.paymentId });
    if (!res.ok) throw new Error(res.error);
    persistPending({
      ...pending,
      orderId: res.orderId,
      holdExpiresAt: new Date(res.holdExpiresAt).getTime(),
    });
    await redirectToCheckout(res.paymentSessionId);
  }, [pending, persistPending]);

  if (restoring) {
    return (
      <Card className="grid min-h-55 place-items-center rounded-xl border-border/60 p-8 shadow-elegant md:p-10">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </Card>
    );
  }

  if (pending) {
    const later = pending.summary.people.filter((p) => p.slot && p.slot !== pending.summary.slot).length;
    return (
      <div className="space-y-6">
        <BookingSteps current={1} />
        <PaySecureScreen
          amount={pending.amount}
          forLabel={`booking fee (${pending.summary.people.length} × ₹${bookingFee})`}
          holdExpiresAt={pending.holdExpiresAt ?? pending.createdAt + PENDING_HOLD_MINUTES * 60 * 1000}
          summaryLine={`Group of ${pending.summary.people.length} · ${pending.summary.date} · from ${slotStartLabel(pending.summary.slot)}${later ? ` · ${later} in a later session` : ""}`}
          onPay={payNow}
        />
        <button
          type="button"
          className="mx-auto block text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
          onClick={releasePending}
        >
          Cancel and edit booking details
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <BookingSteps current={0} />
      <Card className="rounded-xl p-6 md:p-10 shadow-elegant border-border/60">
        {modeToggle}
        <div className="mb-6">
          <h3 className="font-display text-xl font-semibold">Group booking</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Book {GROUP_MIN_PEOPLE}–{GROUP_MAX_PEOPLE} people together. We only need one person&apos;s
            details. Pick an artist and service for each person — if not enough artists are free at your
            time, the rest are booked with the next free artist. ₹{bookingFee} booking fee per person.
          </p>
        </div>

        <form onSubmit={onSubmit} className="space-y-6" noValidate>
          <div className="grid md:grid-cols-2 gap-5">
            <div className="space-y-2">
              <Label htmlFor="g_client_name">Your Name</Label>
              <Input
                id="g_client_name"
                placeholder="Your full name"
                value={clientName}
                onChange={(e) => setClientName(e.target.value)}
                aria-invalid={!!errors.client_name}
              />
              {errors.client_name && <p className="text-xs text-destructive">{errors.client_name}</p>}
            </div>
            <div className="space-y-2">
              <Label htmlFor="g_phone">Phone Number</Label>
              <Input
                id="g_phone"
                inputMode="tel"
                placeholder="+91 XXXXXXXXXX"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                aria-invalid={!!errors.phone}
              />
              {errors.phone && <p className="text-xs text-destructive">{errors.phone}</p>}
            </div>
          </div>

          <div className="grid md:grid-cols-2 gap-5">
            <div className="space-y-2 md:col-span-2">
              <Label>Branch</Label>
              <Select
                value={branch}
                onValueChange={(v) => {
                  setBranch(v);
                  setSlot("");
                }}
              >
                <SelectTrigger aria-invalid={!!errors.branch}>
                  <SelectValue placeholder="Choose branch" />
                </SelectTrigger>
                <SelectContent>
                  {branches.map((b) => (
                    <SelectItem key={b.name} value={b.name}>
                      {b.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {errors.branch && <p className="text-xs text-destructive">{errors.branch}</p>}
            </div>

            <div className="space-y-2">
              <Label>Appointment Date</Label>
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    className={cn("w-full min-w-0 justify-start text-left font-normal", !apptDate && "text-muted-foreground")}
                    aria-invalid={!!errors.appointment_date}
                  >
                    <CalendarIcon className="mr-2 h-4 w-4 shrink-0" />
                    <span className="truncate">{apptDate ? format(apptDate, "EEE, d MMM yyyy") : "Pick a date"}</span>
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0" align="start">
                  <Calendar
                    mode="single"
                    selected={apptDate}
                    onSelect={(d) => {
                      setApptDate(d);
                      setSlot("");
                    }}
                    disabled={(d) => d < new Date(new Date().setHours(0, 0, 0, 0))}
                    autoFocus
                  />
                </PopoverContent>
              </Popover>
              {errors.appointment_date && (
                <p className="text-xs text-destructive">{errors.appointment_date}</p>
              )}
            </div>

            <div className="space-y-2">
              <Label className="flex items-center gap-2">
                Time Slot
                {loadingTaken && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
              </Label>
              <Select value={slot} onValueChange={setSlot} disabled={!branch || !apptDate}>
                <SelectTrigger aria-invalid={!!errors.time_slot}>
                  <SelectValue placeholder={branch && apptDate ? "Choose time" : "Pick branch & date first"} />
                </SelectTrigger>
                <SelectContent>
                  {branchSlots.length === 0 && (
                    <div className="px-2 py-1.5 text-sm text-muted-foreground">
                      No artists are working on this date
                    </div>
                  )}
                  {branchSlots.map((t) => {
                    const free = freeFor(t).length;
                    const cutoffLabel = apptDateStr ? slotCutoffLabel(apptDateStr, t) : null;
                    const past = apptDateStr ? isSlotInPast(apptDateStr, t) : false;
                    return (
                      <SelectItem key={t} value={t} disabled={past || Boolean(cutoffLabel) || free === 0}>
                        {slotStartLabel(t)}
                        {past
                          ? " · passed"
                          : cutoffLabel
                            ? ` · ${cutoffLabel}`
                            : free === 0
                              ? " · fully booked"
                              : ` · ${free} artist${free === 1 ? "" : "s"} free`}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              {errors.time_slot && <p className="text-xs text-destructive">{errors.time_slot}</p>}
            </div>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <Label className="flex items-center gap-2">
                <Users className="h-4 w-4" /> People ({people})
              </Label>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  aria-label="Remove a person"
                  disabled={people <= GROUP_MIN_PEOPLE}
                  onClick={() => setMembers((prev) => prev.slice(0, -1))}
                >
                  <Minus className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  aria-label="Add a person"
                  disabled={people >= GROUP_MAX_PEOPLE}
                  onClick={() => setMembers((prev) => [...prev, { service: "", staff: "", slot: "" }])}
                >
                  <Plus className="h-4 w-4" />
                </Button>
              </div>
            </div>

            {slot && laterCount > 0 && (
              <div className="flex gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-300">
                <Info className="mt-0.5 h-4 w-4 shrink-0" />
                <p>
                  Only {freeArtists.length} artist{freeArtists.length === 1 ? " is" : "s are"} free at{" "}
                  {slotStartLabel(slot)}. We&apos;ve booked the other {laterCount}{" "}
                  {laterCount === 1 ? "person" : "people"} with the next free artist after that session —
                  see the times below. You can change who they get.
                </p>
              </div>
            )}
            {unplaced > 0 && (
              <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                There aren&apos;t enough free artists later on this date for {unplaced === 1 ? "1 person" : `${unplaced} people`}.
                Please pick an earlier time, another date, or fewer people.
              </p>
            )}

            <div className="space-y-3">
              {members.map((m, i) => {
                const isLater = i >= mainCount && !!slot;
                const pickedElsewhere = new Set(
                  members.filter((_, j) => j !== i && j < mainCount).map((x) => x.staff).filter(Boolean),
                );
                const usedLater = new Set(
                  members
                    .filter((_, j) => j !== i && j >= mainCount)
                    .map((x) => optionKey(x.slot, x.staff)),
                );
                return (
                  <div key={i} className="grid gap-3 rounded-lg border border-border/60 p-3 md:grid-cols-[110px_1fr_1fr] md:items-start">
                    <div className="pt-2">
                      <p className="text-sm font-medium">{personLabel(i)}</p>
                      {isLater && m.slot && (
                        <p className="text-xs font-medium text-amber-700 dark:text-amber-400">
                          {slotStartLabel(m.slot)} · next free
                        </p>
                      )}
                    </div>
                    <div className="space-y-1">
                      {isLater ? (
                        <Select
                          value={m.staff ? optionKey(m.slot, m.staff) : ""}
                          onValueChange={(v) => {
                            const [ns, nn] = v.split("|");
                            updateMember(i, { slot: ns, staff: nn });
                          }}
                          disabled={laterOptions.length === 0}
                        >
                          <SelectTrigger aria-invalid={!!errors[`m${i}.staff`]}>
                            <SelectValue placeholder="No artist free later today" />
                          </SelectTrigger>
                          <SelectContent>
                            {laterOptions.map((o) => {
                              const k = optionKey(o.slot, o.name);
                              return (
                                <SelectItem
                                  key={k}
                                  value={k}
                                  disabled={usedLater.has(k)}
                                  icon={<StaffAvatar name={o.name} photoUrl={o.photoUrl} className="mr-2 h-9 w-9" />}
                                >
                                  {slotStartLabel(o.slot)} · {o.name}
                                  {usedLater.has(k) && <span className="ml-2 text-muted-foreground">· picked</span>}
                                </SelectItem>
                              );
                            })}
                          </SelectContent>
                        </Select>
                      ) : (
                        <Select
                          value={m.staff}
                          onValueChange={(v) => updateMember(i, { staff: v, slot })}
                          disabled={!slot}
                        >
                          <SelectTrigger aria-invalid={!!errors[`m${i}.staff`]}>
                            <SelectValue placeholder={slot ? "Choose artist" : "Pick a time first"} />
                          </SelectTrigger>
                          <SelectContent>
                            {freeArtists.map((s) => (
                              <SelectItem
                                key={s.name}
                                value={s.name}
                                disabled={pickedElsewhere.has(s.name)}
                                icon={<StaffAvatar name={s.name} photoUrl={s.photoUrl} className="mr-2 h-9 w-9" />}
                              >
                                {s.name}
                                {s.storeNumber && <span className="ml-2 text-muted-foreground">· Studio {s.storeNumber}</span>}
                                {pickedElsewhere.has(s.name) && <span className="ml-2 text-muted-foreground">· picked</span>}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      {errors[`m${i}.staff`] && (
                        <p className="text-xs text-destructive">{errors[`m${i}.staff`]}</p>
                      )}
                    </div>
                    <div className="space-y-1">
                      <Select value={m.service} onValueChange={(v) => updateMember(i, { service: v })}>
                        <SelectTrigger aria-invalid={!!errors[`m${i}.service`]}>
                          <SelectValue placeholder="Choose service" />
                        </SelectTrigger>
                        <SelectContent>
                          {services.map((s) => (
                            <SelectItem key={s.name} value={s.name}>
                              {s.name} — ₹{s.price}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {errors[`m${i}.service`] && (
                        <p className="text-xs text-destructive">{errors[`m${i}.service`]}</p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="g_special_requests">Special Requests</Label>
            <Textarea
              id="g_special_requests"
              placeholder="Any preferences, allergies, or notes for the group…"
              rows={3}
              maxLength={500}
              value={specialRequests}
              onChange={(e) => setSpecialRequests(e.target.value)}
            />
          </div>

          <div className="rounded-lg bg-muted/50 px-4 py-3 text-sm">
            Booking fee: {people} × ₹{bookingFee} ={" "}
            <span className="font-semibold text-foreground">₹{total}</span>
            <span className="text-muted-foreground"> · service prices are paid at the studio.</span>
          </div>

          <Button
            type="submit"
            disabled={submitting}
            className="w-full bg-gradient-hero hover:opacity-95 text-primary-foreground shadow-soft h-12"
          >
            {submitting ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Holding your slots…
              </>
            ) : (
              <>Continue to payment · ₹{total}</>
            )}
          </Button>
          <p className="text-xs text-center text-muted-foreground">
            We&apos;ll hold these slots for {PAYING_HOLD_MINUTES} minutes while you pay the ₹{total} booking
            fee securely online. ₹{bookingFee} is deducted from each person&apos;s total.
          </p>
        </form>
      </Card>
    </div>
  );
}
