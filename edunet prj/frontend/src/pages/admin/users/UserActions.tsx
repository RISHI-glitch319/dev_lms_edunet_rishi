import { useState, type ReactNode } from "react";
import { Send, Trash2, UserCheck, UserX } from "lucide-react";
import { useActivateUser, useDeactivateUser, useDeleteUser, useResendInvite } from "@/api/users";
import { ApiError } from "@/api/client";
import { useAuth } from "@/auth/useAuth";
import type { EntityId } from "@/types/admin";
import type { User } from "@/types/users";
import { ConfirmActionDialog } from "@/components/admin/ConfirmActionDialog";
import { RowActions } from "@/components/admin/RowActions";
import { UserFormModal } from "./UserFormModal";

/**
 * The user actions shared by All Users and the Browse by Program roster (ELAM-139): edit, activate/deactivate,
 * delete (deactivated users only), and resend invite, each with the same confirm dialogs.
 */
export function useUserActions() {
  const { user: me } = useAuth();
  const activate = useActivateUser();
  const deactivate = useDeactivateUser();
  const remove = useDeleteUser();
  const resend = useResendInvite();
  const [form, setForm] = useState<{ open: boolean; userId?: EntityId }>({ open: false });
  const [toActivate, setToActivate] = useState<User | null>(null);
  const [toDeactivate, setToDeactivate] = useState<User | null>(null);
  const [toDelete, setToDelete] = useState<User | null>(null);
  const [toResend, setToResend] = useState<User | null>(null);

  const isMe = (u: User) => !!me && String(me.id) === String(u.id);
  const openNew = () => setForm({ open: true });
  const openEdit = (id: EntityId) => setForm({ open: true, userId: id });

  /** The row menu (View, Edit, Activate/Deactivate, Resend invite, Delete for inactive users) for one user. */
  const rowActions = (u: User, onView: () => void) => (
    <RowActions
      name={u.full_name}
      onView={onView}
      onEdit={() => openEdit(u.id)}
      extra={[
        u.is_active
          ? {
              key: "deactivate", icon: UserX, label: "Deactivate", tone: "destructive", onClick: () => setToDeactivate(u),
              disabledReason: isMe(u) ? "You can't deactivate your own account" : undefined,
            }
          : {
              key: "activate", icon: UserCheck, label: "Activate", onClick: () => setToActivate(u),
            },
        {
          key: "resend", icon: Send, label: "Resend invite", onClick: () => setToResend(u),
          disabledReason: !u.is_active ? "Inactive users can't be sent an invite" : undefined,
        },
        ...(!u.is_active && !isMe(u)
          ? [
              {
                key: "delete", icon: Trash2, label: "Delete", tone: "destructive" as const, onClick: () => setToDelete(u),
              },
            ]
          : []),
      ]}
    />
  );

  const dialogs: ReactNode = (
    <>
      <UserFormModal open={form.open} onOpenChange={(o) => setForm((f) => ({ ...f, open: o }))} userId={form.userId} />
      {toActivate && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => { if (!o) setToActivate(null); }}
          entityLabel="user"
          title={`Activate ${toActivate.full_name}?`}
          description={
            <p>They'll regain access to the LMS and can sign in again.</p>
          }
          confirmLabel="Activate"
          successMessage={`${toActivate.full_name} was activated`}
          onConfirm={() => activate.mutateAsync(toActivate.id)}
        />
      )}
      {toDeactivate && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => { if (!o) setToDeactivate(null); }}
          entityLabel="user"
          title={`Deactivate ${toDeactivate.full_name}?`}
          description={
            <>
              <p>They'll lose access to the LMS and won't be able to sign in.</p>
              <p>Their records, attendance and results are kept, and you can reactivate or delete them later.</p>
            </>
          }
          tone="destructive"
          confirmLabel="Deactivate"
          successMessage={`${toDeactivate.full_name} was deactivated`}
          onConfirm={() => deactivate.mutateAsync(toDeactivate.id)}
        />
      )}
      {toDelete && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => { if (!o) setToDelete(null); }}
          entityLabel="user"
          title={`Delete ${toDelete.full_name}?`}
          description={
            <>
              <p>This permanently deletes the account and removes them from enrolled batches.</p>
              <p>Trainers assigned to batches must be reassigned before deleting.</p>
            </>
          }
          tone="destructive"
          confirmLabel="Delete permanently"
          successMessage={`${toDelete.full_name} was deleted`}
          onConfirm={() => remove.mutateAsync(toDelete.id)}
        />
      )}
      {toResend && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => { if (!o) setToResend(null); }}
          entityLabel="user"
          title={`Resend the invite to ${toResend.full_name}?`}
          description={
            <>
              <p>A new temporary password will be emailed to <span className="break-all font-medium text-foreground">{toResend.email}</span>.</p>
              <p>The old temporary password stops working.</p>
            </>
          }
          confirmLabel="Resend invite"
          successMessage={`Invite sent again to ${toResend.email}`}
          onConfirm={async () => {
            const res = (await resend.mutateAsync(toResend.id)) as Partial<User> | null;
            if (res?.email_status === "FAILED") {
              throw new ApiError(200, "INVITE_FAILED", "The email couldn't be delivered again. Check the address with an Edit, then try again.");
            }
          }}
        />
      )}
    </>
  );

  return { isMe, openNew, openEdit, rowActions, dialogs };
}
