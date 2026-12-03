import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { TaskList } from './TaskList'
import ui from '../../components/ui.module.css'

// Moje úkoly: otevřené úkoly přidělené uživateli podle termínu, s odkazem na záznam.
export function TasksView() {
  const t = useT()
  const { user } = useSession()
  return (
    <section aria-labelledby="tasks-view-title">
      <div className={ui.toolbar}>
        <h1 id="tasks-view-title">{t('nav.tasks')}</h1>
      </div>
      <TaskList query={{ assignee_id: user.id }} showRelated title={t('tasks.mine')} />
    </section>
  )
}
