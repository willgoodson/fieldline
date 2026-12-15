package scheduling

import (
	"github.com/willgoodson/fieldline/internal/jobs"
	"net/http"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
)

// Register mounts the scheduling routes (src/scheduling/routes.ts).
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	const (
		read   = "jobs:read"
		write  = "jobs:write"
		config = "admin:config"
	)
	svcCtx := func(r *http.Request) Ctx {
		return Ctx{DB: pool, Principal: httpx.PrincipalOf(r), RequestID: httpx.RequestID(r)}
	}
	who := func(r *http.Request) Who {
		return Who{Actor: httpx.PrincipalOf(r).Actor(), RequestID: httpx.RequestID(r)}
	}
	sendCrew := func(w http.ResponseWriter, c *CrewRow, status int) error {
		return httpx.JSON(w, status, ViewOfCrew(c))
	}
	hasKey := func(r *http.Request, k string) bool {
		_, ok := httpx.BodyMap(r)[k]
		return ok
	}

	// --- Crews ----------------------------------------------------------------

	rt.Get("/crews", func(w http.ResponseWriter, r *http.Request) error {
		var f CrewFilter
		if err := httpx.BindQuery(r, &f); err != nil {
			return err
		}
		crews, err := ListCrews(r.Context(), pool, httpx.PrincipalOf(r), f)
		if err != nil {
			return err
		}
		items := make([]CrewView, len(crews))
		for i, c := range crews {
			items[i] = ViewOfCrew(c)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []CrewView `json:"items"`
		}{items})
	}, read)

	rt.Get("/crews/{id}", func(w http.ResponseWriter, r *http.Request) error {
		c, err := GetCrew(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		return sendCrew(w, c, http.StatusOK)
	}, read)

	rt.Post("/crews", func(w http.ResponseWriter, r *http.Request) error {
		var in CrewInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		c, err := CreateCrew(r.Context(), pool, in, who(r))
		if err != nil {
			return err
		}
		return sendCrew(w, c, http.StatusCreated)
	}, config)

	rt.Patch("/crews/{id}", func(w http.ResponseWriter, r *http.Request) error {
		var patch CrewPatch
		var body struct {
			Name       *string `json:"name"`
			Department *string `json:"department"`
			Active     *bool   `json:"active"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		patch = CrewPatch{Name: body.Name, Department: body.Department, Active: body.Active, HasDept: hasKey(r, "department")}
		c, err := UpdateCrew(r.Context(), pool, r.PathValue("id"), patch, who(r))
		if err != nil {
			return err
		}
		return sendCrew(w, c, http.StatusOK)
	}, config)

	rt.Delete("/crews/{id}", func(w http.ResponseWriter, r *http.Request) error {
		if err := DeleteCrew(r.Context(), pool, r.PathValue("id"), who(r)); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, config)

	rt.Put("/crews/{id}/members/{clientId}", func(w http.ResponseWriter, r *http.Request) error {
		var body struct {
			IsLead *bool `json:"isLead"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		c, err := SetCrewMember(r.Context(), pool, r.PathValue("id"), r.PathValue("clientId"), body.IsLead != nil && *body.IsLead, who(r))
		if err != nil {
			return err
		}
		return sendCrew(w, c, http.StatusOK)
	}, config)

	rt.Delete("/crews/{id}/members/{clientId}", func(w http.ResponseWriter, r *http.Request) error {
		c, err := RemoveCrewMember(r.Context(), pool, r.PathValue("id"), r.PathValue("clientId"), who(r))
		if err != nil {
			return err
		}
		return sendCrew(w, c, http.StatusOK)
	}, config)

	// --- Assignments ----------------------------------------------------------

	rt.Get("/jobs/{id}/assignments", func(w http.ResponseWriter, r *http.Request) error {
		rows, err := ListJobAssignments(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		items := make([]AssignmentView, len(rows))
		for i, a := range rows {
			items[i] = ViewOfAssignment(a)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []AssignmentView `json:"items"`
		}{items})
	}, read)

	rt.Post("/jobs/{id}/assignments", func(w http.ResponseWriter, r *http.Request) error {
		var in CreateAssignmentInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		a, conflicts, err := CreateAssignment(r.Context(), svcCtx(r), r.PathValue("id"), in)
		if err != nil {
			return err
		}
		// The booking stands even if the workflow step after it cannot run; the job then stays where it was.
		moved := ""
		if in.Advance {
			moved, _ = jobs.RunBookingTransition(r.Context(), svcCtx(r), r.PathValue("id"))
		}
		httpx.SetETag(w, a.Version)
		return httpx.JSON(w, http.StatusCreated, Result{Assignment: ViewOfAssignment(a), Conflicts: conflicts, Transitioned: moved})
	}, write)

	rt.Get("/assignments/{id}", func(w http.ResponseWriter, r *http.Request) error {
		a, err := GetAssignment(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		httpx.SetETag(w, a.Version)
		return httpx.JSON(w, http.StatusOK, ViewOfAssignment(a))
	}, read)

	rt.Patch("/assignments/{id}", func(w http.ResponseWriter, r *http.Request) error {
		expected, err := httpx.IfMatch(r)
		if err != nil {
			return err
		}
		if expected == nil {
			return httpx.PreconditionRequired("PATCH requires an If-Match header with the assignment ETag")
		}
		var body struct {
			CrewID           *string `json:"crewId"`
			WindowStart      *string `json:"windowStart"`
			WindowEnd        *string `json:"windowEnd"`
			EstimatedMinutes *int    `json:"estimatedMinutes"`
			Status           *string `json:"status"`
			Notes            *string `json:"notes"`
			ReassignOrg      *bool   `json:"reassignOrg"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		patch := UpdateAssignmentInput{CrewID: body.CrewID, WindowStart: body.WindowStart, WindowEnd: body.WindowEnd,
			EstimatedMinutes: body.EstimatedMinutes, Status: body.Status, Notes: body.Notes, ReassignOrg: body.ReassignOrg,
			HasCrewID: hasKey(r, "crewId"), HasWindowStart: hasKey(r, "windowStart"), HasWindowEnd: hasKey(r, "windowEnd"),
			HasEstimated: hasKey(r, "estimatedMinutes"), HasReassign: hasKey(r, "reassignOrg"), HasNotes: hasKey(r, "notes")}
		a, conflicts, err := UpdateAssignment(r.Context(), svcCtx(r), r.PathValue("id"), patch, expected)
		if err != nil {
			return err
		}
		httpx.SetETag(w, a.Version)
		return httpx.JSON(w, http.StatusOK, Result{Assignment: ViewOfAssignment(a), Conflicts: conflicts})
	}, write)

	// --- Dispatch board -------------------------------------------------------

	rt.Get("/schedule", func(w http.ResponseWriter, r *http.Request) error {
		var q ScheduleQuery
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		res, err := Schedule(r.Context(), pool, httpx.PrincipalOf(r), q)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, read)

	rt.Get("/me/work", func(w http.ResponseWriter, r *http.Request) error {
		var q MyWorkQuery
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		res, err := MyWork(r.Context(), pool, httpx.PrincipalOf(r), q)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, read)

	rt.Get("/crews/{id}/route", func(w http.ResponseWriter, r *http.Request) error {
		var q RouteRange
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		res, err := SuggestRoute(r.Context(), pool, httpx.PrincipalOf(r), r.PathValue("id"), q)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, read)

	rt.Post("/crews/{id}/route/apply", func(w http.ResponseWriter, r *http.Request) error {
		var body ApplyRange
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		res, err := ApplyRoute(r.Context(), svcCtx(r), r.PathValue("id"), body)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, write)
}
