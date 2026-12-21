import { definePort } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'

// Porty podprocesů (ADR-139). Vlastní je modul podprocesů D8, implementuje je modul příloh.

// Posuzovaná verze smlouvy právní kontroly (ADR-63). Čte přílohu se sdíleným zámkem řádku, aby souběžná archivace
// počkala na spuštění právní kontroly a pak ji viděla jako posuzovanou verzi, kterou archivovat nejde.
// Port je volitelný: modul příloh jde vypnout (ADR-137) a podprocesy bez něj běží dál, jen právní kontrolu nespustí.
export type SubjectAttachment = { id: string; parentType: string; parentId: string; status: string }
export type SubjectAttachments = (tx: Db | Tx, id: string) => Promise<SubjectAttachment | null>

export const subjectAttachmentsPort = definePort<SubjectAttachments>('processes', 'subject_attachments', { optional: true })

export const allProcessPorts = [subjectAttachmentsPort]
