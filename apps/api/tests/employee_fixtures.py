from fastapi.testclient import TestClient


EMPLOYEE_ID = "10000001"


def sign_in(client: TestClient, prefix: str = "", employee_id: str = EMPLOYEE_ID) -> TestClient:
    result = client.post(f"{prefix}/api/auth/employee/login", json={"employee_id": employee_id})
    assert result.status_code == 200, result.text
    client.headers["X-Employee-Token"] = result.json()["token"]
    return client
