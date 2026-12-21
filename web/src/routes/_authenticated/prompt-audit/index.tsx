import { createFileRoute, redirect } from '@tanstack/react-router'

import { PromptAuditPage } from '@/features/prompt-audit'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/_authenticated/prompt-audit/')({
  beforeLoad: () => {
    const { auth } = useAuthStore.getState()
    if (auth.user?.role !== ROLE.SUPER_ADMIN) {
      throw redirect({ to: '/403' })
    }
  },
  component: PromptAuditPage,
})
