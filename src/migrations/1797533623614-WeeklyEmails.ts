import { MigrationInterface, QueryRunner } from 'typeorm'

export class WeeklyEmails1797533623614 implements MigrationInterface {
  name = 'WeeklyEmails1797533623614'

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" ADD "emailUpdates" boolean NOT NULL DEFAULT true`,
    )
    await queryRunner.query(
      `ALTER TABLE "users" ADD "lastWeeklyEmailAt" TIMESTAMP`,
    )
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" DROP COLUMN "lastWeeklyEmailAt"`,
    )
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "emailUpdates"`)
  }
}
