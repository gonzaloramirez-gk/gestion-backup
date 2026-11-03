CREATE INDEX "idx_task_assignments_assigned_by" ON "tracker"."task_assignments" USING btree ("assigned_by");--> statement-breakpoint
CREATE INDEX "idx_task_bank_created_by" ON "tracker"."task_bank" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "idx_task_group_members_person" ON "tracker"."task_group_members" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "idx_vacation_requests_user" ON "tracker"."vacation_requests" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_vacation_requests_member" ON "tracker"."vacation_requests" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "idx_vac_sup_req_user" ON "tracker"."vacation_supervisor_requests" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_weekend_manual_candidates_person" ON "tracker"."weekend_manual_candidates" USING btree ("person_id");