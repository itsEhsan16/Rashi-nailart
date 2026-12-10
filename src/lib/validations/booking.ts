import { z } from "zod";

import { BRANCHES, GROUP_MAX_PEOPLE, GROUP_MIN_PEOPLE } from "@/lib/salon-data";

/**
 * Server-side branch vocabulary. Re-exported from @/lib/salon-data rather than
 * re-declared — these were two independent literals, and a branch added to one
 * silently 400'd through the other. Keep the import direction this way:
 * salon-data has no dependencies, so importing it here is free, whereas the
 * reverse would pull zod into every client consumer of salon-data.
 */
export const BRANCHES_TUPLE = BRANCHES;

/** +91 / 10-digit Indian mobile. */
export const phoneSchema = z
  .string()
  .trim()
  .regex(
    /^(\+91[\s-]?)?[6-9]\d{9}$/,
    "Enter a valid 10-digit Indian mobile number",
  );

/** Client-side form shape (date is a Date object from the calendar). */
export const bookingFormSchema = z.object({
  client_name: z.string().trim().min(1, "Please enter your name").max(100),
  phone: phoneSchema,
  branch: z.enum(BRANCHES_TUPLE),
  appointment_date: z.date({ required_error: "Pick a date" }),
  time_slot: z.string().min(1, "Pick a time slot"),
  service: z.string().min(1, "Choose a service"),
  staff_name: z.string().min(1, "Choose an artist"),
  special_requests: z.string().max(500).optional(),
});
export type BookingFormValues = z.infer<typeof bookingFormSchema>;

/** Server action input (date already formatted yyyy-MM-dd). */
export const createBookingInputSchema = z.object({
  client_name: z.string().trim().min(1).max(100),
  phone: phoneSchema,
  branch: z.enum(BRANCHES_TUPLE),
  appointment_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  time_slot: z.string().min(1).max(50),
  service: z.string().min(1).max(100),
  staff_name: z.string().min(1).max(50),
  special_requests: z.string().max(500).optional().nullable(),
});
export type CreateBookingInput = z.infer<typeof createBookingInputSchema>;

/**
 * One person in a group booking. Every person gets a real artist. `time_slot`
 * is that person's own session: the group's chosen slot, or a later session the
 * same day when no artist was free in the chosen one (the form fills that in
 * with the next free artist).
 */
export const groupMemberSchema = z.object({
  service: z.string().min(1, "Choose a service for every person").max(100),
  staff_name: z.string().min(1, "Every person needs an artist").max(50),
  time_slot: z.string().min(1).max(50),
});
export type GroupMemberInput = z.infer<typeof groupMemberSchema>;

/** Server action input for a group booking (date already formatted yyyy-MM-dd). */
export const createGroupBookingInputSchema = z
  .object({
    client_name: z.string().trim().min(1).max(100),
    phone: phoneSchema,
    branch: z.enum(BRANCHES_TUPLE),
    appointment_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
    /** The time the group asked for (the first person's session). */
    time_slot: z.string().min(1).max(50),
    special_requests: z.string().max(500).optional().nullable(),
    members: z
      .array(groupMemberSchema)
      .min(GROUP_MIN_PEOPLE, `A group booking needs at least ${GROUP_MIN_PEOPLE} people`)
      .max(GROUP_MAX_PEOPLE, `A group booking can have at most ${GROUP_MAX_PEOPLE} people`),
  })
  .refine(
    (d) => {
      const keys = d.members.map((m) => `${m.staff_name.toLowerCase()}|${m.time_slot}`);
      return new Set(keys).size === keys.length;
    },
    { message: "An artist can only take one person per session", path: ["members"] },
  );
export type CreateGroupBookingInput = z.infer<typeof createGroupBookingInputSchema>;
