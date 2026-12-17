import { Request, Response, Router } from 'express'
import { StatusCodes } from 'http-status-codes'

import { UserRoleEnum } from '../@types/user'
import { AppDataSource } from '../data-source'
import { Configurations } from '../entities/configurations'
import { User } from '../entities/user'
import { generalResponse } from '../helpers/constants'
import { sendWeeklyUpdate } from '../helpers/emailService'
import verifyAdmin from '../helpers/verifyAdmin'
import {
  unsubscribeSignature,
  WEEKLY_EMAIL_MESSAGE,
  weeklyContentFor,
} from '../services/weeklyEmail.service'
import catchController from '../utils/catchControllerAsyncs'

const users = () => AppDataSource.getRepository(User)

const page = (title: string, body: string) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;background:#f4f8f5;margin:0;padding:48px 16px;text-align:center">
<div style="max-width:420px;margin:auto;background:#fff;border-radius:16px;padding:32px">
<h1 style="color:#026937;font-size:22px">${title}</h1><p style="color:#555">${body}</p>
<p><a href="https://www.carusrecycling.com" style="color:#026937">Back to Carus</a></p>
</div></body></html>`

async function unsubscribe(req: Request, res: Response) {
  const source =
    req.method === 'POST' ? { ...req.query, ...req.body } : req.query
  const id = String(source.u ?? '')
  const signature = String(source.s ?? '')
  const valid =
    /^[0-9a-f-]{36}$/i.test(id) && signature === unsubscribeSignature(id)
  if (valid) await users().update({ id }, { emailUpdates: false })

  return res
    .status(valid ? StatusCodes.OK : StatusCodes.BAD_REQUEST)
    .send(
      valid
        ? page(
            "You're unsubscribed",
            "You won't get the weekly Carus update any more. Pickup and account emails still arrive as usual.",
          )
        : page('Link not valid', 'This unsubscribe link looks broken.'),
    )
}

// Sends the admin a preview of both versions of this week's email
const sendTestWeeklyEmail = catchController(
  async (req: Request, res: Response) => {
    const admin = req.user as User
    const note =
      (
        await AppDataSource.getRepository(Configurations).findOne({
          where: { type: WEEKLY_EMAIL_MESSAGE },
        })
      )?.value?.trim() || null
    const sample = (role: UserRoleEnum) =>
      users().findOne({
        where: { role, status: 'ACTIVE' },
        order: { createdAt: 'DESC' },
      })
    const previews = (
      await Promise.all([
        sample(UserRoleEnum.USER),
        sample(UserRoleEnum.BUSINESS),
      ])
    ).filter((u): u is User => !!u)

    for (const person of previews) {
      const content = await weeklyContentFor(person, note)
      await sendWeeklyUpdate(admin.email as string, {
        ...content,
        first_name: admin.first_name ?? content.first_name,
        subject: `[Preview, ${
          person.role === 'business' ? 'business' : 'customer'
        }] ${content.subject}`,
      })
    }
    return res
      .status(StatusCodes.OK)
      .json(
        generalResponse(
          StatusCodes.OK,
          { sent: previews.length },
          [],
          `Sent ${previews.length} preview email(s) to ${admin.email}`,
        ),
      )
  },
)

const router = Router()
router.get('/unsubscribe', unsubscribe)
// One-click unsubscribe from mail apps (List-Unsubscribe-Post)
router.post('/unsubscribe', unsubscribe)
router.post('/weekly/test', verifyAdmin, sendTestWeeklyEmail)

export default router
