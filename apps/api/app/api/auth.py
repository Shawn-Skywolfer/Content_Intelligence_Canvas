from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.container import get_container
from app.services.employee_auth import EMPLOYEE_ID, authenticate, issue_token

router = APIRouter(prefix="/api/auth/employee", tags=["employee-auth"])


class EmployeeLogin(BaseModel):
    employee_id: str


@router.post("/login")
def login(request: EmployeeLogin) -> dict[str, str]:
    if not EMPLOYEE_ID.fullmatch(request.employee_id):
        raise HTTPException(422, "请输入 8 位数字工号")
    get_container().workspace.login_employee(request.employee_id)
    return {"employee_id": request.employee_id, "token": issue_token(request.employee_id)}


@router.get("/me")
def me(employee_id: str = Depends(authenticate)) -> dict[str, str]:
    return {"employee_id": employee_id}


@router.post("/logout")
def logout() -> dict[str, bool]:
    return {"ok": True}
