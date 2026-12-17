import crypto from 'crypto'
import cron from 'node-cron'
import { In, IsNull, LessThan, Or } from 'typeorm'

import { UserRoleEnum } from '../@types/user'
import {
  ACTIVE_STATUSES,
  addDays,
  todayInLagos,
} from '../business/services/schedule.service'
import { AppDataSource } from '../data-source'
import { BusinessProfile } from '../entities/businessProfile'
import {
  BusinessPickup,
  BusinessPickupStatusEnum,
} from '../entities/businessSchedule'
import { Configurations } from '../entities/configurations'
import { Schedule } from '../entities/schedule'
import { User } from '../entities/user'
import { Wallet } from '../entities/wallet'
import { sendWeeklyUpdate, WeeklyUpdateContent } from '../helpers/emailService'

// Weekly "how you can earn" email to every verified customer and business.
//
//   WEEKLY_EMAILS_ENABLED=true   turns the Monday send on (off by default)
//   Config "weekly_email_message" an optional note from the team, shown at
//                                the top (set on the admin Config page)
//
// Runs Mondays 9am Lagos. Each person gets at most one a week (lastWeeklyEmailAt),
// so a restart or a second run the same week sends nothing twice.

export const WEEKLY_EMAIL_MESSAGE = 'weekly_email_message'
const SEND_GAP_MS = 600 // stay under the email provider's rate limit

const CUSTOMER_TIPS = [
  'Rinse and flatten plastic bottles before pickup. They are easier to weigh and you earn for every kg.',
  'Ask your neighbours to put their recyclables with yours. One bigger pickup earns more points.',
  'Keep a separate bag for cans and bottles in your kitchen. It fills up faster than you think.',
  'You can turn your points into airtime, data or cash, or donate them to a cause on the Donations page.',
  'Book your pickup a few days ahead to get the time that suits you.',
]
const BUSINESS_TIPS = [
  'Put labelled bins where staff throw away the most plastic: kitchens, break rooms and loading bays.',
  'Clean, sorted materials are collected faster and weigh more accurately.',
  'Use the monthly numbers on your Pickup data page in your ESG and sustainability reports.',
  'Expecting extra waste after an event? Request a quick pickup from your Schedule page.',
  'Have more than one location? Add your branches from the Locations page.',
]

const users = () => AppDataSource.getRepository(User)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const weekNumber = () => Math.floor(Date.now() / (7 * 86_400_000))
const kg = (n: number) =>
  `${n.toLocaleString('en-NG', { maximumFractionDigits: 1 })} kg`

const frontend = () =>
  process.env.FRONTEND_URL ?? 'https://www.carusrecycling.com'
const backend = () =>
  process.env.BACKEND_URL ?? 'https://api.carusrecycling.com'

// Unsubscribe links are signed so nobody can unsubscribe someone else
export const unsubscribeSignature = (userId: string) =>
  crypto
    .createHmac('sha256', process.env.JWT_SECRET as string)
    .update(`unsubscribe:${userId}`)
    .digest('hex')
    .slice(0, 32)

const unsubscribeLink = (userId: string) =>
  `${backend()}/v1/emails/unsubscribe?u=${userId}&s=${unsubscribeSignature(
    userId,
  )}`

async function teamNote() {
  const row = await AppDataSource.getRepository(Configurations).findOne({
    where: { type: WEEKLY_EMAIL_MESSAGE },
  })
  return row?.value?.trim() || null
}

async function customerContent(
  user: User,
  note: string | null,
): Promise<WeeklyUpdateContent> {
  const [wallet, rate, pickups] = await Promise.all([
    AppDataSource.getRepository(Wallet).findOne({
      where: { user: { id: user.id } },
    }),
    AppDataSource.getRepository(Configurations).findOne({
      where: { type: 'point_to_naira' },
    }),
    AppDataSource.getRepository(Schedule).count({
      where: { user: { id: user.id }, status: 'fulfilled' },
    }),
  ])
  const points = Number(wallet?.points ?? 0)
  const naira = points * (Number(rate?.value) || 0)
  return {
    first_name: user.first_name ?? 'there',
    subject: 'Turn your recyclables into money this week',
    headline: 'Your recycling, this week',
    lines: [
      'Every bottle, can and carton you recycle with Carus earns you points you can turn into cash, airtime or data.',
      pickups
        ? 'Keep it going: book your next pickup and we will collect from your door.'
        : 'You have not booked a pickup yet. It takes a minute, and we collect from your door.',
    ],
    stats: [
      { label: 'Points', value: points.toLocaleString('en-NG') },
      ...(naira > 0
        ? [
            {
              label: 'Worth about',
              value: `₦${Math.floor(naira).toLocaleString('en-NG')}`,
            },
          ]
        : []),
      { label: 'Pickups done', value: String(pickups) },
    ],
    tip: CUSTOMER_TIPS[weekNumber() % CUSTOMER_TIPS.length],
    note,
    ctaText: 'Book a pickup',
    ctaLink: `${frontend()}/dashboard`,
    unsubscribeLink: unsubscribeLink(user.id as string),
  }
}

async function businessContent(
  user: User,
  note: string | null,
): Promise<WeeklyUpdateContent> {
  const today = todayInLagos()
  const monthStart = `${today.slice(0, 7)}-01`
  const pickups = AppDataSource.getRepository(BusinessPickup)
  const [profile, month, next] = await Promise.all([
    AppDataSource.getRepository(BusinessProfile).findOne({
      where: { user: { id: user.id } },
    }),
    pickups
      .createQueryBuilder('p')
      .select('COALESCE(SUM(p.totalWeightKg), 0)', 'kg')
      .addSelect('COUNT(*)', 'count')
      .where('p.businessId = :id', { id: user.id })
      .andWhere('p.status = :done', {
        done: BusinessPickupStatusEnum.COMPLETED,
      })
      .andWhere('p.date >= :monthStart', { monthStart })
      .getRawOne(),
    pickups
      .createQueryBuilder('p')
      .select("TO_CHAR(MIN(p.date), 'YYYY-MM-DD')", 'date')
      .where('p.businessId = :id', { id: user.id })
      .andWhere('p.status IN (:...active)', { active: ACTIVE_STATUSES })
      .andWhere('p.date >= :today', { today })
      .andWhere('p.date <= :until', { until: addDays(today, 30) })
      .getRawOne(),
  ])
  const nextDate = next?.date
    ? new Date(`${next.date}T12:00:00Z`).toLocaleDateString('en-GB', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        timeZone: 'UTC',
      })
    : null
  const name = profile?.branchName
    ? `${profile.companyName} (${profile.branchName})`
    : profile?.companyName ?? 'your business'
  return {
    first_name: user.first_name ?? 'there',
    subject: `Your recycling update for ${name}`,
    headline: `This month at ${name}`,
    lines: [
      nextDate
        ? `Your next pickup is on ${nextDate}.`
        : 'You have no pickup booked in the next 30 days. Request one from your Schedule page and we will confirm it.',
      'Carus pays for your recyclables by the kg, and every collection is recorded with photos in your portal.',
    ],
    stats: [
      { label: 'Recycled this month', value: kg(Number(month?.kg ?? 0)) },
      { label: 'Pickups this month', value: String(Number(month?.count ?? 0)) },
    ],
    tip: BUSINESS_TIPS[weekNumber() % BUSINESS_TIPS.length],
    note,
    ctaText: 'Open your business portal',
    ctaLink: `${frontend()}/business/dashboard`,
    unsubscribeLink: unsubscribeLink(user.id as string),
  }
}

export const weeklyContentFor = (user: User, note: string | null) =>
  user.role === UserRoleEnum.BUSINESS
    ? businessContent(user, note)
    : customerContent(user, note)

// Sends this week's email to everyone due one. Returns how many were sent.
export async function sendWeeklyEmails() {
  const note = await teamNote()
  const due = await users().find({
    where: {
      role: In([UserRoleEnum.USER, UserRoleEnum.BUSINESS]),
      status: 'ACTIVE',
      isDisabled: false,
      emailUpdates: true,
      lastWeeklyEmailAt: Or(
        IsNull(),
        LessThan(new Date(Date.now() - 6 * 86_400_000)),
      ),
    },
  })

  let sent = 0
  for (const user of due) {
    try {
      await sendWeeklyUpdate(
        user.email as string,
        await weeklyContentFor(user, note),
      )
      await users().update({ id: user.id }, { lastWeeklyEmailAt: new Date() })
      sent += 1
    } catch (err) {
      console.error(`Weekly email to user ${user.id} failed`, err)
    }
    await sleep(SEND_GAP_MS)
  }
  console.log(`Weekly emails: sent ${sent} of ${due.length}`)
  return sent
}

export function initWeeklyEmails() {
  if (process.env.WEEKLY_EMAILS_ENABLED !== 'true') {
    console.log('Weekly emails are off (set WEEKLY_EMAILS_ENABLED=true)')
    return
  }
  cron.schedule(
    '0 9 * * 1',
    () => {
      sendWeeklyEmails().catch((err) =>
        console.error('Weekly emails failed', err),
      )
    },
    { timezone: 'Africa/Lagos' },
  )
  console.log('Weekly emails scheduled: Mondays 9am Lagos time')
}
