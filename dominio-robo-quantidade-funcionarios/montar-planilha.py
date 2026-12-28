# -*- coding: utf-8 -*-
"""Conta empregados por situacao e monta a planilha.
uso: montar-planilha.py empregados.txt empresas.txt saida.xlsx [data dd/mm/aaaa]
Os .txt sao os PDFs do Dominio passados pelo  pdftotext -table
"""
import re, sys, os, collections, unicodedata

DEMITIDO = {8, 23}                 # demitido e transferido: nao estao mais na empresa
FERIAS = {9, 30}                   # ferias e recesso do estagiario
DESCR = {1: 'Trabalhando', 2: 'Afastamento direitos integrais', 3: 'Acid. trabalho superior a 15 dias',
    4: 'Serviço militar', 5: 'Licença maternidade', 6: 'Doença superior a 15 dias', 7: 'Licença sem vencimento',
    8: 'Demitido', 9: 'Férias', 10: 'Novo afast. mesmo acid. trabalho', 11: 'Prorrogação licença maternidade',
    12: 'Novo afast. mesma doença', 13: 'Mandato sindical', 14: 'Aposent. invalidez - acidente de trabalho',
    15: 'Aposent. invalidez - doença profissional', 16: 'Aposent. invalidez - outros',
    17: 'Acid. trabalho até 15 dias', 18: 'Doença até 15 dias', 19: 'Aborto não criminoso',
    20: 'Licença maternidade adoção 1 ano', 21: 'Licença maternidade adoção 1 a 4 anos',
    22: 'Licença maternidade adoção 4 a 8 anos', 23: 'Transferido', 24: 'Outros motivos de afastamento',
    30: 'Recesso do estagiário', 32: 'Licença paternidade', 34: 'Suspensão', 35: 'Cárcere',
    39: 'Ausência justificada', 47: 'Licença prêmio', 55: 'Doença profissional superior a 15 dias',
    56: 'Novo afast. mesma doença profissional', 57: 'Prorrogação licença paternidade'}


class Erro(Exception):
    pass


def limpo(s):
    s = unicodedata.normalize('NFD', s.upper())
    return ''.join(c for c in s if not unicodedata.combining(c))


def junto(s):
    return re.sub(r'[^A-Z0-9]', '', limpo(s))


def palavras(s):
    return [p for p in re.findall(r'[A-Z0-9]+', limpo(s)) if p not in ('DE', 'DA', 'DO', 'E')]


def ler_empresas(texto):
    r = []
    for l in texto.replace('\f', '\n').split('\n'):
        m = re.match(r'(\d{1,6})\s{2,}(\S.*?)\s{2,}(\S.*?)\s{2,}(\S+)', l)
        if m:
            r.append((int(m[1]), m[2], m[3]))
    if not r:
        raise Erro('a relacao de empresas veio vazia')
    return sorted(r)


def ler_empregados(texto, data=None):
    blocos, espera = [], None
    for p in texto.split('\f'):
        if not p.strip():
            continue
        pg = re.search(r'P.gina:\s+(\d+)/(\d+)', p)
        if not pg:
            raise Erro('pagina sem numeracao no relatorio de empregados')
        em = re.search(r'Emiss.o:\s+(\d\d/\d\d/\d{4})', p)
        if data and (not em or em[1] != data):
            raise Erro('o relatorio nao foi emitido hoje')
        nome = re.split(r'\s{2,}P.gina:', next(x for x in p.split('\n') if x.strip()))[0]
        nome = re.sub(r'\s+', ' ', nome).strip()
        n, de = int(pg[1]), int(pg[2])
        if n == 1:
            if espera:
                raise Erro('faltou pagina da empresa ' + blocos[-1]['nome'])
            blocos.append({'nome': nome, 'sit': collections.Counter(), 'total': None})
        elif espera != (nome, n, de):
            raise Erro('paginas fora de ordem em ' + nome)
        b = blocos[-1]
        espera = (nome, n + 1, de) if n < de else None
        for l in p.split('\n'):               # admissao, situacao, idade (e salario, se marcado)
            m = re.search(r'\d\d/\d\d/\d{4}\s+(\d{1,3})\s+\d{1,3}(?:\s+[\d.]+,\d\d)?\s*$', l)
            if m:
                b['sit'][int(m[1])] += 1
        t = re.search(r'Total de empregados:\s+([\d.]+)', p)
        if t:
            b['total'] = int(t[1].replace('.', ''))
    if not blocos or espera:
        raise Erro('o relatorio de empregados veio incompleto')
    for b in blocos:
        if sum(b['sit'].values()) != b['total']:
            raise Erro('%s: contei %d e o Dominio diz %s' % (b['nome'], sum(b['sit'].values()), b['total']))
    return blocos


def nota(nome, emp):
    """Quanto o nome impresso no relatorio parece com a empresa do cadastro."""
    _, apelido, razao = emp
    a, r = junto(nome), junto(razao)
    if a == r or (len(nome) >= 38 and r.startswith(a)):
        v = 3.0
    elif r.startswith(a) or a.startswith(r):
        v = 2.5
    else:
        v = 0.0
    alvo = palavras(apelido) + palavras(razao)
    ps = palavras(nome)
    ok = sum(any(x == y or (len(y) >= 3 and x.startswith(y)) or (len(x) >= 3 and y.startswith(x)) for y in alvo) for x in ps)
    v = max(v, 2.0 * ok / max(1, len(ps)) if ok >= max(1, len(ps) * .6) else 0)
    ap = palavras(apelido)
    v += .6 * sum(any(x == y or (len(y) >= 3 and x.startswith(y)) for y in ps) for x in ap) / len(ps) if ps else 0
    if re.search(r'LC[A-Z]{0,2}P[A-Z]{0,2}R|LCD|FISCAL', limpo(apelido)) and not re.search('LCD|FISCAL', limpo(nome)):
        v -= .8                             # cadastros so de livro caixa / fiscal
    return v


def casar(blocos, emps):
    """O relatorio sai em ordem de codigo: acha o melhor encaixe crescente e marca os duvidosos."""
    n, m = len(blocos), len(emps)
    N = [[nota(b['nome'], e) for e in emps] for b in blocos]
    ini = [[0.0] * (m + 1) for _ in range(n + 1)]
    fim = [[0.0] * (m + 1) for _ in range(n + 1)]
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            ini[i][j] = max(ini[i - 1][j], ini[i][j - 1], ini[i - 1][j - 1] + (N[i - 1][j - 1] if N[i - 1][j - 1] >= 1 else -9))
    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            fim[i][j] = max(fim[i + 1][j], fim[i][j + 1], fim[i + 1][j + 1] + (N[i][j] if N[i][j] >= 1 else -9))
    for i, b in enumerate(blocos):
        op = sorted(((ini[i][j] + N[i][j] + fim[i + 1][j + 1], j) for j in range(m) if N[i][j] >= 1), reverse=True)
        if not op or op[0][0] < ini[n][m] - 1e-6:
            b['cod'], b['apelido'], b['obs'] = None, '', 'código não identificado'
            continue
        j = op[0][1]
        b['cod'], b['apelido'], b['obs'] = emps[j][0], emps[j][1], ''
        if len(op) > 1 and op[0][0] - op[1][0] < .35:
            b['obs'] = 'conferir o código: pode ser %d ou %d' % tuple(sorted((emps[j][0], emps[op[1][1]][0])))


def main(a):
    data = a[4] if len(a) > 4 else None
    blocos = ler_empregados(open(a[1], encoding='utf-8').read(), data)
    emps = ler_empresas(open(a[2], encoding='utf-8').read())
    casar(blocos, emps)
    linhas, exemplo = [], 0
    for b in blocos:
        s = b['sit']
        b['at'] = s[1]
        b['fe'] = sum(v for k, v in s.items() if k in FERIAS)
        b['af'] = sum(v for k, v in s.items() if k != 1 and k not in FERIAS and k not in DEMITIDO)
        b['mot'] = '; '.join('%d %s' % (v, DESCR.get(k, 'situação %d' % k)) for k, v in sorted(s.items())
                             if k != 1 and k not in FERIAS and k not in DEMITIDO)
        if limpo(b['nome']).startswith('EMPRESA EXEMPLO'):       # empresas ficticias que vem com o Dominio
            exemplo += 1
        elif b['at'] + b['fe'] + b['af']:
            linhas.append(b)
    em = re.search(r'Emiss.o:\s+(\d\d/\d\d/\d{4})', open(a[1], encoding='utf-8').read())[1]
    hr = re.search(r'Horas:\s+(\d\d:\d\d)', open(a[1], encoding='utf-8').read())
    planilha(a[3], linhas, em, hr[1] if hr else '', len(blocos) - len(linhas) - exemplo)
    print('OK empresas=%d ativos=%d ferias=%d afastados=%d conferir=%d paginas_empresas=%d' % (
        len(linhas), sum(b['at'] for b in linhas), sum(b['fe'] for b in linhas), sum(b['af'] for b in linhas),
        sum(bool(b['obs']) for b in linhas), len(blocos)))


def planilha(saida, linhas, em, hr, zerados):
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
    wb = Workbook(); w = wb.active; w.title = 'Quantidade'
    w['A1'] = 'Quantidade de funcionários por empresa'; w['A1'].font = Font(bold=True, size=14)
    w['A2'] = 'Situação no Domínio Folha em %s às %s' % (em, hr)
    w['A2'].font = Font(color='555555')
    cab = ['Código', 'Empresa', 'Apelido', 'Ativos (trabalhando)', 'De férias', 'Afastados', 'Total', 'Motivo do afastamento', 'Observação']
    L = 4
    for c, t in enumerate(cab, 1):
        x = w.cell(L, c, t); x.font = Font(bold=True, color='FFFFFF'); x.fill = PatternFill('solid', fgColor='0E4F61')
        x.alignment = Alignment(horizontal='center', vertical='center', wrap_text=True)
    w.row_dimensions[L].height = 32
    fina = Border(bottom=Side(style='hair', color='BBBBBB'))
    for i, b in enumerate(linhas, L + 1):
        v = [b['cod'], b['nome'], b['apelido'], b['at'], b['fe'], b['af'], '=SUM(D%d:F%d)' % (i, i), b['mot'], b['obs']]
        for c, t in enumerate(v, 1):
            x = w.cell(i, c, t); x.border = fina
            if c == 1 or 4 <= c <= 7:
                x.alignment = Alignment(horizontal='center')
        if b['obs']:
            w.cell(i, 9).font = Font(color='C00000')
    u = L + len(linhas); t = u + 1
    w.cell(t, 2, 'TOTAL')
    for c in 'DEFG':
        w['%s%d' % (c, t)] = '=SUM(%s%d:%s%d)' % (c, L + 1, c, u)
        w['%s%d' % (c, t)].alignment = Alignment(horizontal='center')
    for c in range(1, 10):
        w.cell(t, c).font = Font(bold=True); w.cell(t, c).fill = PatternFill('solid', fgColor='E3EEF1')
    w.cell(t + 2, 1, 'Só empregados (sócios/pró-labore não entram). Demitidos e transferidos não são contados. '
                     '%d empresa(s) com todos os empregados já desligados ficaram de fora. As empresas de exemplo do Domínio também.' % zerados).font = Font(italic=True, color='555555')
    for c, l in zip('ABCDEFGHI', (9, 46, 25, 14, 10, 11, 9, 46, 40)):
        w.column_dimensions[c].width = l
    w.freeze_panes = 'C5'; w.auto_filter.ref = 'A%d:I%d' % (L, u)
    w.page_setup.orientation = 'landscape'; w.page_setup.fitToWidth = 1; w.page_setup.fitToHeight = 0
    w.sheet_properties.pageSetUpPr.fitToPage = True; w.print_title_rows = '4:4'
    tmp = saida + '.tmp'
    wb.save(tmp); os.replace(tmp, saida)


if __name__ == '__main__':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
        main(sys.argv)
    except Erro as e:
        print('ERRO ' + str(e)); sys.exit(1)
