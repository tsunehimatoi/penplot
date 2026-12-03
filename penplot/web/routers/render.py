from typing import Optional

from fastapi import APIRouter, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, StreamingResponse

from ..schemas import (FileInfo, PlacementInfo, RenderExport, RenderFragmentRequest, RenderFragmentResult,
                       RenderResult, RenderSave, RenderTextRequest, Task, TaskRef)
from ..schemas import ClearRecords, ClearedRecords
from ._util import attachment, wait_or_202

router = APIRouter(tags=['render'])


@router.post('/render/text', response_model=RenderResult, responses={202: {'model': TaskRef}})
async def render_text(body: RenderTextRequest, request: Request,
                      wait: float = Query(5.0, ge=0, le=60)):
    c = request.app.state.ctx
    slot = request.headers.get('x-render-slot')
    task = await run_in_threadpool(c.render.submit_text, body, slot)
    return await wait_or_202(c, task, wait)


@router.post('/render/fragment', response_model=RenderFragmentResult)
async def render_fragment(body: RenderFragmentRequest, request: Request):
    """Fast LRU-cached vector fragment render for math / chart / svg blocks."""
    c = request.app.state.ctx
    return await run_in_threadpool(c.render.render_fragment, body)


@router.get('/render/{rid}', response_model=RenderResult)
def get_render(rid: str, request: Request):
    return request.app.state.ctx.render.get(rid)


@router.get('/render/{rid}/pages/{index}/preview.svg', response_class=Response,
            responses={200: {'content': {'image/svg+xml': {}}}})
def preview_svg(rid: str, index: int, request: Request,
                space: str = Query('page', pattern='^(page|machine)$'), travel: int = 0):
    svg = request.app.state.ctx.render.preview_svg(rid, index, space, bool(travel))
    return Response(svg, media_type='image/svg+xml', headers={'Cache-Control': 'private, max-age=3600'})


@router.get('/render/{rid}/pages/{index}/placement', response_model=PlacementInfo)
def placement(rid: str, index: int, request: Request, dx_mm: float = 0.0, dy_mm: float = 0.0):
    """Where the page lands on the machine bed (machine coords, y up): work area, paper outline,
    drawing bbox, origin, frame path. dx_mm/dy_mm preview a placement shift (page mm right/down);
    apply it with job/render overrides {"placement": {"dx_mm", "dy_mm"}}."""
    return request.app.state.ctx.render.placement(rid, index, dx_mm, dy_mm)


@router.get('/render/{rid}/pages/{index}/placement.svg', response_class=Response,
            responses={200: {'content': {'image/svg+xml': {}}}})
def placement_svg(rid: str, index: int, request: Request, dx_mm: float = 0.0, dy_mm: float = 0.0):
    svg = request.app.state.ctx.render.placement_svg(rid, index, dx_mm, dy_mm)
    return Response(svg, media_type='image/svg+xml', headers={'Cache-Control': 'private, max-age=60'})


@router.get('/render/{rid}/pages/{index}/paths', response_class=Response,
            responses={200: {'content': {'application/octet-stream': {}}}})
def paths_bin(rid: str, index: int, request: Request,
              space: str = Query('page', pattern='^(page|machine)$')):
    """Binary polylines, little endian: u32 magic 'PPL1', u32 n, u32 offsets[n+1]
    (point index), f32 xy[2*offsets[n]]. Page space: mm, y down."""
    data = request.app.state.ctx.render.paths_bin(rid, index, space)
    return Response(data, media_type='application/octet-stream',
                    headers={'Cache-Control': 'private, max-age=3600'})


@router.get('/render/{rid}/paths-stream', response_class=StreamingResponse,
            responses={200: {'content': {'application/octet-stream': {}}}})
def paths_stream(rid: str, request: Request,
                 space: str = Query('page', pattern='^(page|machine)$')):
    return StreamingResponse(request.app.state.ctx.render.paths_stream(rid, space),
                             media_type='application/octet-stream',
                             headers={'Cache-Control': 'private, max-age=3600', 'X-Accel-Buffering': 'no'})


@router.get('/render/{rid}/pages/{index}/gcode', response_class=FileResponse)
def page_gcode(rid: str, index: int, request: Request):
    path = request.app.state.ctx.render.gcode_path(rid, index)
    return FileResponse(path, media_type='text/plain; charset=utf-8',
                        headers={'Content-Disposition': attachment('%s-p%d.gcode' % (rid, index + 1))})


@router.post('/render/{rid}/save', response_model=list[FileInfo], status_code=201)
def save_render(rid: str, body: RenderSave, request: Request):
    return request.app.state.ctx.render.save(rid, body.page, body.name)


@router.post('/render/{rid}/export', response_class=Response,
             responses={200: {'content': {'application/octet-stream': {}}}, 202: {'model': TaskRef}})
async def export_render(rid: str, body: RenderExport, request: Request):
    c = request.app.state.ctx
    data, name, mime = await run_in_threadpool(c.render.export, rid, body)
    return Response(data, media_type=mime, headers={'Content-Disposition': attachment(name)})


@router.get('/tasks', response_model=list[Task], tags=['tasks'])
def list_tasks(request: Request, state: Optional[str] = None):
    return request.app.state.ctx.tasks.list(state)


@router.get('/tasks/{task_id}', response_model=Task, tags=['tasks'])
def get_task(task_id: str, request: Request):
    return request.app.state.ctx.tasks.get(task_id).to_dict()


@router.post('/tasks/clear', response_model=ClearedRecords, tags=['tasks'])
def clear_tasks(body: ClearRecords, request: Request):
    return request.app.state.ctx.tasks.clear(body.ids)


@router.delete('/tasks/{task_id}', response_model=Task, tags=['tasks'])
def cancel_task(task_id: str, request: Request):
    return request.app.state.ctx.tasks.cancel(task_id).to_dict()
