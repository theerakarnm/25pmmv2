import { BrowserRouter, Route, Routes } from "react-router";
import { ProtectedRoute } from "./components/protected-route.tsx";
import { SettingsGate } from "./components/settings-gate.tsx";
import { SessionProvider } from "./session-provider.tsx";
import { Apply } from "./pages/apply.tsx";
import { Dashboard } from "./pages/dashboard.tsx";
import { NotFound } from "./pages/not-found.tsx";
import { PatientDetail } from "./pages/patient-detail.tsx";
import { PatientHistory } from "./pages/patient-history.tsx";
import { Patients } from "./pages/patients.tsx";
import { ProtocolForm } from "./pages/protocol-form.tsx";
import { Protocols } from "./pages/protocols.tsx";
import { SetPassword } from "./pages/set-password.tsx";
import { Settings } from "./pages/settings.tsx";
import { SignIn } from "./pages/sign-in.tsx";
import { Staff } from "./pages/staff.tsx";

export function App() {
  return (
    <BrowserRouter>
      <SessionProvider>
        <Routes>
          <Route path="/sign-in" element={<SignIn />} />
          <Route path="/staff/set-password" element={<SetPassword />} />
          <Route element={<ProtectedRoute />}>
            <Route index element={<Dashboard />} />
            <Route path="protocols" element={<Protocols />} />
            <Route path="protocols/new" element={<ProtocolForm />} />
            <Route path="protocols/:id" element={<ProtocolForm />} />
            <Route path="patients" element={<Patients />} />
            <Route path="patients/:id" element={<PatientDetail />} />
            <Route path="patients/:id/history" element={<PatientHistory />} />
            <Route path="apply" element={<Apply />} />
            <Route element={<SettingsGate />}>
              <Route path="settings" element={<Settings />} />
              <Route path="settings/staff" element={<Staff />} />
            </Route>
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </SessionProvider>
    </BrowserRouter>
  );
}
