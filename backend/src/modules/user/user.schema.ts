import { z } from "zod";

// change-password enforces entropy; signup is length-only — intentional, do not retro-fit.

export const updateProfileSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Name must be at least 2 characters")
    .max(100, "Name cannot exceed 100 characters"),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Invalid email address"),
});

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]).{8,128}$/;

const passwordChangeFields = {
  newPassword: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128, "Password cannot exceed 128 characters")
    .regex(
      PASSWORD_REGEX,
      "Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character"
    ),
  confirmPassword: z
    .string()
    .min(1, "Password confirmation is required"),
};

const passwordsMatch = (data: { newPassword: string; confirmPassword: string }) =>
  data.newPassword === data.confirmPassword;

const passwordMatchError = {
  message: "Passwords do not match",
  path: ["confirmPassword"],
};

export const changePasswordSchema = z
  .object({
    currentPassword: z
      .string()
      .min(1, "Current password is required"),
    ...passwordChangeFields,
  })
  .refine(passwordsMatch, passwordMatchError);

export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

export const setPasswordSchema = z
  .object({
    ...passwordChangeFields,
  })
  .refine(passwordsMatch, passwordMatchError);

export type SetPasswordInput = z.infer<typeof setPasswordSchema>;

export const changePasswordRequestSchema = z
  .object({
    currentPassword: z.string().optional(),
    ...passwordChangeFields,
  })
  .refine(passwordsMatch, passwordMatchError);

export type ChangePasswordRequestInput = z.infer<typeof changePasswordRequestSchema>;

export const deleteAccountSchema = z.object({
  password: z
    .string()
    .min(1, "Password is required to confirm account deletion"),
});

export type DeleteAccountInput = z.infer<typeof deleteAccountSchema>;

export const deleteAccountByEmailSchema = z.object({
  confirmEmail: z
    .string()
    .trim()
    .min(1, "Email confirmation is required to delete your account")
    .toLowerCase(),
});

export type DeleteAccountByEmailInput = z.infer<typeof deleteAccountByEmailSchema>;

export const deleteAccountRequestSchema = z
  .object({
    password: z.string().optional(),
    confirmEmail: z.string().optional(),
  })
  .refine(
    (data) => Boolean(data.password?.trim() || data.confirmEmail?.trim()),
    {
      message: "Password or email confirmation is required to confirm account deletion",
    }
  );

export type DeleteAccountRequestInput = z.infer<typeof deleteAccountRequestSchema>;
