CREATE INDEX "idx_task_assignments_assigned_by" ON "Gestion_supervisores"."task_assignments" USING btree ("assigned_by");--> statement-breakpoint
CREATE INDEX "idx_task_bank_created_by" ON "Gestion_supervisores"."task_bank" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "idx_task_group_members_person" ON "Gestion_supervisores"."task_group_members" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "idx_vacation_requests_user" ON "Gestion_supervisores"."vacation_requests" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_vacation_requests_member" ON "Gestion_supervisores"."vacation_requests" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "idx_vac_sup_req_user" ON "Gestion_supervisores"."vacation_supervisor_requests" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_weekend_manual_candidates_person" ON "Gestion_supervisores"."weekend_manual_candidates" USING btree ("person_id");